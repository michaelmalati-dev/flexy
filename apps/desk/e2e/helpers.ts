import { expect, type Page } from "@playwright/test";

export const PASSWORD = process.env.E2E_PASSWORD ?? "example-password-123";
export const PHONE = { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
export const LANDSCAPE = { viewport: { width: 812, height: 375 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
/**
 * A name no earlier run used, prefixed so test records are easy to find and
 * remove. The same for the whole run (run.sh sets E2E_RUN): Playwright reruns
 * beforeAll in a new worker after a failure, and that must find, not repeat,
 * what the first one made.
 */
const RUN = process.env.E2E_RUN ?? Date.now().toString(36);
export const qa = (what: string) => `qa_test_${what}_${RUN}`;

export async function signIn(page: Page, email: string, password = PASSWORD): Promise<void> {
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  // The team has the account button; a client has Password and Sign out in the portal header.
  await expect(accountButton(page).or(page.getByRole("button", { name: "Sign out" }))).toBeVisible();
}

/**
 * The button that opens the account menu (Password, Sign out): the person at
 * the foot of the sidebar, or the avatar in a phone's top bar (B4 slice 0).
 */
export function accountButton(page: Page) {
  return page.getByRole("button", { name: /^Account: / });
}

/** Opens the account menu and chooses Password or Sign out. */
export async function accountMenu(page: Page, item: "Password" | "Sign out"): Promise<void> {
  if (await accountButton(page).count()) {
    await accountButton(page).click();
    await page.getByRole("menuitem", { name: item }).click();
  } else {
    await page.getByRole("button", { name: item, exact: true }).click();
  }
}

/** Opens a screen from the menu, through the Menu button on a phone. */
export async function open(page: Page, label: string): Promise<void> {
  const menu = page.getByRole("button", { name: "Menu" });
  if (await menu.isVisible()) await menu.click();
  await page.locator("nav").getByRole("button", { name: label, exact: true }).click();
}

/** Calls the API as whoever is signed in on the page. `also` lists other answers that are fine (409: made by an earlier try). */
export async function api<T = unknown>(page: Page, path: string, body: unknown, also: number[] = []): Promise<T> {
  const base = new URL(page.url()).origin;
  const res = await page.request.post(`${base}${path}`, { data: body, headers: { origin: base } });
  if (!also.includes(res.status())) expect(res.status(), `${path}: ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as T;
}

/**
 * The page's width beyond the screen's: 0 when nothing widens it. Measured
 * against the screen size the test set, not window.innerWidth: a phone widens
 * its layout viewport to fit a too-wide page, so innerWidth grows with it.
 */
export async function overflow(page: Page): Promise<number> {
  const screen = page.viewportSize()!.width;
  return page.evaluate((w) => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - w, screen);
}

/** Whether a tap at the middle of the element lands on it, not on something drawn over it. */
export async function tappable(page: Page, selector: ReturnType<Page["locator"]>): Promise<boolean> {
  const box = await selector.boundingBox();
  if (!box) return false;
  return selector.evaluate((el, p) => {
    const hit = document.elementFromPoint(p.x, p.y);
    return !!hit && (hit === el || el.contains(hit));
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
}
