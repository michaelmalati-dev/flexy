// QA round 4, Time Mediums:
//   M-4  the 24-hours-a-day limit holds when entries for one day arrive at once;
//   M-5  the same entry id, a timesheet submit and a timer start sent several
//        times at once land once, and the others get a retry's answer or a
//        409, never a 500 (duplicate key);
//   M-6  stopping the timer can't log time on a day that hasn't happened yet.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskTime, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}

describe.skipIf(!DATABASE_URL)("Taper Desk: time under concurrency (QA round 4, M-4, M-5, M-6)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let time: DeskTime;
  let priya: DeskUser, sam: DeskUser;
  let now = new Date("2026-12-10T22:00:00Z"); // 4 pm in Tulsa: UTC is still Dec 10
  const minutesOn = async (userId: string, day: string) =>
    Number((await db.owner.query("select coalesce(sum(minutes), 0) as m from desk_time_entry where user_id = $1 and work_date = $2", [userId, day])).rows[0]!.m);

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId, () => now);
    time = new DeskTime(db.pool, org.orgId, () => now);
    const owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("M-4: ten 5-hour entries at once for one day keep the day at 24 hours or less", async () => {
    for (const [who, day] of [[priya, "2026-10-13"], [sam, "2026-11-11"]] as const) {
      const results = await Promise.all(Array.from({ length: 10 }, () => code(time.addEntry(who, { id: randomUUID(), workDate: day, minutes: 300, description: "qa_test_cap" }))));
      expect(results.filter((r) => r === "resolved")).toHaveLength(4);
      expect(new Set(results.filter((r) => r !== "resolved"))).toEqual(new Set(["BAD_INPUT"]));
      expect(await minutesOn(who.id, day)).toBe(1200);
    }
  });

  it("M-5: the same entry sent ten times at once is saved once and every request gets it", async () => {
    const id = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => code(time.addEntry(sam, { id, workDate: "2026-10-15", minutes: 5 }))));
    expect(results).toEqual(Array(10).fill("resolved"));
    expect(await minutesOn(sam.id, "2026-10-15")).toBe(5);
  });

  it("M-5: an entry id another person used is refused as taken (409)", async () => {
    const id = randomUUID();
    await time.addEntry(priya, { id, workDate: "2026-10-16", minutes: 5 });
    expect(await code(time.addEntry(sam, { id, workDate: "2026-10-16", minutes: 5 }))).toBe("ID_TAKEN");
  });

  it("M-5: ten submits of one week at once submit it once; the rest are told it's submitted", async () => {
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-09-15", minutes: 60 });
    const results = await Promise.all(Array.from({ length: 10 }, () => code(time.submitWeek(sam, "2026-09-14"))));
    expect(results.filter((r) => r === "resolved")).toHaveLength(1);
    expect(new Set(results.filter((r) => r !== "resolved"))).toEqual(new Set(["TIMESHEET_LOCKED"]));
    const events = await db.owner.query("select count(*) from desk_timesheet_event where user_id = $1 and week_start = '2026-09-14'", [sam.id]);
    expect(Number(events.rows[0]!.count)).toBe(1);
  });

  it("M-5: eight timer starts at once start one timer; the rest are told one is running", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => code(time.startTimer(priya, {}))));
    expect(results.filter((r) => r === "resolved")).toHaveLength(1);
    expect(new Set(results.filter((r) => r !== "resolved"))).toEqual(new Set(["TIMER_RUNNING"]));
    await time.discardTimer(priya);
  });

  it("M-6: stopping the timer refuses tomorrow, like a hand-entered entry", async () => {
    await time.startTimer(sam, {});
    now = new Date(now.getTime() + 60_000);
    expect(await code(time.stopTimer(sam, { id: randomUUID(), workDate: "2026-12-11" }))).toBe("BAD_INPUT");
    expect(await code(time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-11", minutes: 1 }))).toBe("BAD_INPUT");
    const e = await time.stopTimer(sam, { id: randomUUID(), workDate: "2026-12-10" });
    expect(e).toMatchObject({ workDate: "2026-12-10", minutes: 1 });
  });
});
