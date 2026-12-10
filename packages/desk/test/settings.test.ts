// Settings: the cost rate and company holidays, and what they change in Time,
// Schedule and Workload.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import {
  DeskAuth, DeskAuthError, DeskProjects, DeskSchedule, DeskSettings, DeskTime, DeskWork, DeskWorkload, computeSchedule, createApi, workCalendar, type DeskUser,
} from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("the working calendar with holidays", () => {
  it("skips holidays like weekends, and rolls a holiday to the next working day", () => {
    const cal = workCalendar(["2026-12-25", "2026-12-26"]); // a Friday, and a Saturday that changes nothing
    expect(cal.date(cal.index("2026-12-24"))).toBe("2026-12-24");
    expect(cal.date(cal.index("2026-12-24") + 1)).toBe("2026-12-28"); // Thursday, then Monday
    expect(cal.index("2026-12-25")).toBe(cal.index("2026-12-28"));
    const plain = workCalendar();
    expect(plain.date(plain.index("2026-12-24") + 1)).toBe("2026-12-25");
  });
  it("moves a schedule's finish past a holiday", () => {
    const inputs = [{ id: "a", hours: 24, doneOn: null, dependsOn: [] }];
    expect(computeSchedule(inputs, { today: "2026-12-23" }).releaseOn).toBe("2026-12-25");
    expect(computeSchedule(inputs, { today: "2026-12-23", holidays: ["2026-12-25"] }).releaseOn).toBe("2026-12-28");
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk settings", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let settings: DeskSettings;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser;
  const clock = new Date("2026-12-21T15:00:00Z"); // a Monday

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    settings = new DeskSettings(db.pool, org.orgId, () => clock);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("starts at $90 an hour in the company's time zone; only partners and owners change the rate", async () => {
    const s = await settings.get(val);
    expect(s).toMatchObject({ costRateCents: 9000, currency: "USD", timeZone: "America/Chicago", today: "2026-12-21", holidays: [], canChange: false });
    expect((await settings.get(priya)).canChange).toBe(true);
    expect(await code(settings.setCostRate(sam, 10000))).toBe("ROLE_NOT_ALLOWED");
    for (const bad of [-1, 1.5, 100_001, "100"]) expect(await code(settings.setCostRate(priya, bad))).toBe("BAD_INPUT");
  });

  it("applies a new rate to time logged from then on, and leaves earlier time as it was", async () => {
    const time = new DeskTime(db.pool, org.orgId, () => clock);
    const before = await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-21", minutes: 60 });
    expect(before.costMinor).toBe(9000);
    expect((await settings.setCostRate(priya, 12000)).costRateCents).toBe(12000);
    expect((await settings.setCostRate(owner, 12500)).costRateCents).toBe(12500);
    const after = await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-21", minutes: 60 });
    expect(after.costMinor).toBe(12500);
    const week = await time.week(sam, "2026-12-21");
    expect(week.entries.find((e) => e.id === before.id)!.costMinor).toBe(9000);
  });

  it("adds and removes holidays; adding the same day again is a no-op, another name is refused", async () => {
    expect(await code(settings.addHoliday(sam, { day: "2026-12-25", name: "Christmas Day" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(settings.addHoliday(priya, { day: "2026-02-30", name: "Nope" }))).toBe("BAD_INPUT");
    expect(await code(settings.addHoliday(priya, { day: "2026-12-25", name: " " }))).toBe("BAD_INPUT");
    let s = await settings.addHoliday(priya, { day: "2026-12-25", name: "Christmas Day" });
    s = await settings.addHoliday(priya, { day: "2026-12-25", name: "Christmas Day" });
    expect(s.holidays).toEqual([{ day: "2026-12-25", name: "Christmas Day", byName: "Priya" }]);
    expect(await code(settings.addHoliday(owner, { day: "2026-12-25", name: "Xmas" }))).toBe("BAD_INPUT");
    await settings.addHoliday(owner, { day: "2027-01-01", name: "New Year's Day" });
    expect((await settings.removeHoliday(owner, "2027-01-01")).holidays.map((h) => h.day)).toEqual(["2026-12-25"]);
    expect((await settings.removeHoliday(owner, "2027-01-01")).holidays).toHaveLength(1);
  });

  it("makes Schedule skip a holiday and Workload take it out of everyone's hours", async () => {
    // Christmas (Friday Dec 25) is a holiday from the test above.
    const work = new DeskWork(db.pool, org.orgId, () => clock);
    const projects = new DeskProjects(db.pool, org.orgId, () => clock);
    const pid = randomUUID();
    await projects.create(sam, { id: pid, name: "Year end", startsOn: "2026-12-23" });
    const w = await work.create(sam, { id: randomUUID(), title: "Close the year", assigneeId: sam.id });
    await projects.addItem(sam, pid, w.id);
    const sched = new DeskSchedule(db.pool, org.orgId, () => clock);
    await sched.setEstimate(sam, w.id, 24);
    expect((await sched.get(pid, sam)).releaseOn).toBe("2026-12-28"); // Wed, Thu, then Monday
    const load = await new DeskWorkload(db.pool, org.orgId, () => clock).get(val, { from: "2026-12-21" });
    const week = load.people.find((p) => p.name === "Sam")!.cells[0]!;
    expect(week).toMatchObject({ weekStart: "2026-12-21", capacityHours: 32 });
  });

  it("serves settings over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { settings });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "priya@taper.example", password: PW } });
    const cookie = String(si.headers["set-cookie"]).split(";")[0]!;
    const post = (path: string, body: unknown) => api({ method: "POST", path, headers: { ...h, cookie }, body });
    expect((await post("/api/settings/holidays", { day: "2027-05-31", name: "Memorial Day" })).status).toBe(200);
    expect((await post("/api/settings/holidays/remove", { day: "2027-05-31" })).status).toBe(200);
    expect(((await post("/api/settings/cost-rate", { cents: 9000 })).body as { costRateCents: number }).costRateCents).toBe(9000);
    expect((await api({ method: "GET", path: "/api/settings", headers: { ...h, cookie }, body: undefined })).status).toBe(200);
  });
});
