// B4 slice 11: the client's sign-in, portal, request page and phone layout, and
// the team's read-only Client view (decision 42), at 1280 px and 375 px. Out per
// decision 40: files, help articles, sign-in links. A client never sees HELP-n,
// the team's numbers or internal notes (decisions 33 and 45).

import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { PHONE, accountMenu, api, open, overflow, qa, signIn } from "./helpers";

async function portalHome(page: Page) {
  await expect(page.getByRole("heading", { level: 1, name: "Your requests" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Ask for help" })).toBeVisible();
  await expect(page.getByText("You only see your own company's requests.")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("HELP-");
  for (const gone of ["These may already answer it", "Attach a file", "Email me a sign-in link"]) await expect(page.getByText(gone)).toHaveCount(0);
}

test("sign in: Taper Support, the company line, no link or second step", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByLabel("Taper")).toBeVisible();
  await expect(page.getByText("Support", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByText("Use the email your company gave us.")).toBeVisible();
  await expect(page.getByText("You will only see your own company's tickets.")).toBeVisible();
  for (const gone of ["Forgot password", "sign-in link", "second step"]) await expect(page.getByText(gone)).toHaveCount(0);
  await page.getByLabel("Email").fill("jo@acme.example");
  await page.getByLabel("Password").fill("not-the-password-1");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
});

test.describe("at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("the portal: header, Ask for help sends a request that shows its own number, the page chats", async ({ page }) => {
    await signIn(page, "bob@globex.example");
    await portalHome(page);
    await expect(page.locator(".portal-name")).toHaveText("Bob Reyes");
    await expect(page.locator(".portal-co")).toHaveText("Globex");
    expect(await overflow(page)).toBeLessThanOrEqual(0);

    const subject = qa("b11_ask");
    await page.getByLabel("What do you need?").fill(subject);
    await page.getByLabel("Tell us more").fill("Something is wrong.");
    await page.getByLabel("How urgent is it?").selectOption({ label: "This week" });
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page.getByRole("status")).toContainText(/Sent\. Your request number is #\d+\. We will reply here and by email\./);
    const card = page.locator(".req-card", { hasText: subject });
    await expect(card).toContainText("Received");
    await expect(card.getByRole("list", { name: /Where request \d+ stands/ })).toContainText("Fix in progress");

    await card.getByRole("button", { name: subject }).click();
    await expect(page.getByRole("heading", { level: 1, name: subject })).toBeVisible();
    await expect(page.getByRole("link", { name: "Your requests" }).or(page.getByRole("button", { name: "Your requests" }).first())).toBeVisible();
    await expect(page.getByRole("heading", { name: "Details" })).toBeVisible();
    await expect(page.locator(".portal-details")).toContainText("This week");
    await page.getByLabel("Your reply").fill("One more thing.");
    await page.getByRole("button", { name: "Send reply" }).click();
    await expect(page.getByRole("status")).toContainText("Sent. We will reply here and by email.");
    await expect(page.locator(".bubbles")).toContainText("One more thing.");
    await expect(page.getByText("Our team's private notes are never shown here.")).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("a team member's internal note never reaches the client, and the client view for the company hides it too", async ({ page, browser }) => {
    await signIn(page, "mike@taper.example");
    const note = qa("b11_secret");
    const subject = qa("b11_note");
    const id = randomUUID();
    await api(page, "/api/tickets", { id, subject, body: "Hello", priority: "low", partyId: await companyId(page) });
    await api(page, `/api/tickets/${id}/messages`, { id: randomUUID(), body: note, visibility: "internal" });
    // The client's page.
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const jo = await ctx.newPage();
    await jo.goto(new URL(page.url()).origin);
    await signIn(jo, "bob@globex.example");
    await jo.locator(".req-card", { hasText: subject }).getByRole("button", { name: subject }).click();
    await expect(jo.locator(".bubbles")).toContainText("Hello");
    await expect(jo.locator("main")).not.toContainText(note);
    await ctx.close();
    // The team's preview of the same company.
    await open(page, "Client view");
    await page.getByLabel("Show the client view for").selectOption({ label: "Globex" });
    await page.locator(".req-card", { hasText: subject }).getByRole("button", { name: subject }).click();
    await expect(page.locator(".bubbles")).toContainText("Hello");
    await expect(page.locator(".portal.preview")).not.toContainText(note);
    await expect(page.locator(".portal.preview")).not.toContainText("HELP-");
  });

  test("Client view: a company's portal, read only, with no Ask for help and no reply box", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Client view");
    await expect(page.getByLabel("Show the client view for")).toBeVisible();
    await expect(page.getByText(/Nothing here sends/)).toBeVisible();
    const view = page.locator(".portal.preview");
    await expect(view.getByRole("heading", { name: "Your requests" })).toBeVisible();
    await expect(view.getByRole("heading", { name: "Ask for help" })).toHaveCount(0);
    await view.locator(".req-title").first().click();
    await expect(view.getByRole("button", { name: "Send reply" })).toHaveCount(0);
    await expect(view.getByRole("button", { name: "Sign out" })).toHaveCount(0);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("Roles and security offers Preview the client view, which opens it", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Client access");
    await page.getByRole("button", { name: "Roles and security" }).click();
    await page.getByRole("button", { name: "Preview the client view" }).click();
    await expect(page.getByLabel("Show the client view for")).toBeVisible();
  });

  test("a client admin keeps People below the mock, and Sign out works", async ({ page }) => {
    await signIn(page, "jo@acme.example");
    await open(page, "People");
    await expect(page.getByRole("heading", { name: "People" })).toBeVisible();
    await accountMenu(page, "Sign out");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  });

  test("a client user without portal admin sees no People link", async ({ page }) => {
    await signIn(page, "ann@acme.example");
    await expect(page.locator("nav[aria-label=Portal] button")).toHaveCount(0);
    await portalHome(page);
  });
});

test.describe("at 375 px", () => {
  test.use(PHONE);

  test("the phone portal lists requests, with Ask for help behind one button", async ({ page }) => {
    await signIn(page, "jo@acme.example");
    await expect(page.getByRole("heading", { level: 1, name: "Your requests" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Ask for help" })).toBeHidden();
    await expect(page.locator(".portal-who-phone")).toHaveText("Jo, Acme Corp");
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.getByRole("button", { name: "+ Ask for help" }).click();
    await expect(page.getByRole("heading", { name: "Ask for help" })).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.getByRole("button", { name: "Close" }).click();
    await page.locator(".req-title").first().click();
    await expect(page.getByRole("heading", { name: "Details" })).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("Client view fits a phone", async ({ page }) => {
    await signIn(page, "mike@taper.example");
    await open(page, "Client view");
    await expect(page.locator(".portal.preview")).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });
});

async function companyId(page: Page): Promise<string> {
  const base = new URL(page.url()).origin;
  const res = await page.request.get(`${base}/api/customers`);
  const body = (await res.json()) as { customers: { id: string; name: string }[] };
  return body.customers.find((c) => c.name === "Globex")!.id;
}
