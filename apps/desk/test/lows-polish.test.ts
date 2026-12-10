// QA round 2, Lows (email and phone): a bad DESK_SITE_URL is refused when the
// site starts, and an email's link opens the right screen and item.

import { describe, expect, it } from "vitest";
import { createDeskFunction } from "../server/function";
import { readLink } from "../src/link";

const ID = "0d3c4e1a-1111-4222-8333-444455556666";

describe("the site address setting", () => {
  it("refuses an address with no scheme, or a script, before anything is sent", async () => {
    for (const bad of ["desk.taper.example", "javascript:alert(1)", "ftp://desk.taper.example"]) {
      const res = await createDeskFunction({ DESK_DATABASE_URL: "postgres://x", DESK_ORG_ID: "o", DESK_SITE_URL: bad })(new Request("https://desk.example/api/me"));
      expect(res.status, bad).toBe(503);
      expect((await res.json() as { message: string }).message).toMatch(/site address/);
    }
  });
});

describe("email links", () => {
  const visible = new Set(["overview", "tickets", "updates"]);
  it("opens the screen and the item an email names", () => {
    expect(readLink(visible, `?go=tickets&id=${ID}`)).toEqual({ page: "tickets", id: ID });
    expect(readLink(visible, `?go=updates&id=${ID.toUpperCase()}`)).toEqual({ page: "updates", id: ID });
  });
  it("ignores a screen this login doesn't have, and an id that isn't one", () => {
    expect(readLink(visible, `?go=outbox&id=${ID}`)).toBeNull();
    expect(readLink(visible, "?go=tickets&id=../../x")).toEqual({ page: "tickets", id: null });
    expect(readLink(visible, "")).toBeNull();
  });
});
