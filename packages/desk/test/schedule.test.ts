// Schedule: working-day dates, the path that sets the finish, the what-if, links
// and estimates, and who may see or change them, in the code and the database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskProjects, DeskSchedule, DeskWork, computeSchedule, createApi, workdayDate, workdayIndex, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe("working days", () => {
  it("rolls weekends to Monday and round-trips", () => {
    expect(workdayDate(workdayIndex("2026-12-09"))).toBe("2026-12-09"); // Wednesday
    expect(workdayDate(workdayIndex("2026-12-12"))).toBe("2026-12-14"); // Saturday -> Monday
    expect(workdayDate(workdayIndex("2026-12-13"))).toBe("2026-12-14"); // Sunday -> Monday
    expect(workdayIndex("2026-12-14") - workdayIndex("2026-12-11")).toBe(1); // Friday -> Monday
  });
});

describe("computeSchedule", () => {
  const T = "2026-12-09"; // Wednesday
  const t = (id: string, hours: number | null, dependsOn: string[] = [], doneOn: string | null = null) => ({ id, hours, dependsOn, doneOn });

  it("runs a chain back to back and marks it critical, with slack on the side branch", () => {
    // a (1 day) -> b (2 days) -> c (1 day); side d (1 day) feeds c.
    const r = computeSchedule([t("a", 8), t("b", 16, ["a"]), t("c", 8, ["b", "d"]), t("d", 8)], { today: T });
    const by = Object.fromEntries(r.tasks.map((x) => [x.id, x]));
    expect(by.a).toMatchObject({ startsOn: "2026-12-09", finishesOn: "2026-12-09", critical: true, slackDays: 0 });
    expect(by.b).toMatchObject({ startsOn: "2026-12-10", finishesOn: "2026-12-11", critical: true });
    expect(by.c).toMatchObject({ startsOn: "2026-12-14", finishesOn: "2026-12-14", critical: true }); // over the weekend
    expect(by.d).toMatchObject({ startsOn: "2026-12-09", critical: false, slackDays: 2 });
    expect(r.releaseOn).toBe("2026-12-14");
  });

  it("a slip on the critical path moves the release; a slip off it uses the slack", () => {
    const inputs = [t("a", 8), t("b", 16, ["a"]), t("c", 8, ["b", "d"]), t("d", 8)];
    expect(computeSchedule(inputs, { today: T, slip: { id: "b", days: 3 } }).releaseOn).toBe("2026-12-17");
    expect(computeSchedule(inputs, { today: T, slip: { id: "d", days: 2 } }).releaseOn).toBe("2026-12-14");
    expect(computeSchedule(inputs, { today: T, slip: { id: "d", days: 3 } }).releaseOn).toBe("2026-12-15");
  });

  it("treats done work as finished and unestimated work as one day", () => {
    const r = computeSchedule([t("a", 40, [], "2026-12-08"), t("b", null, ["a"])], { today: T });
    expect(r.tasks[0]).toMatchObject({ done: true, days: 0, critical: false });
    expect(r.tasks[1]).toMatchObject({ estimated: false, days: 1, startsOn: "2026-12-09" });
    expect(computeSchedule([t("a", 8, [], "2026-12-08")], { today: T }).releaseOn).toBeNull();
  });

  it("does not start before the project does", () => {
    const r = computeSchedule([t("a", 8)], { today: T, startsOn: "2027-01-04" });
    expect(r.tasks[0]!.startsOn).toBe("2027-01-04");
  });

  it("refuses a loop", () => {
    expect(() => computeSchedule([t("a", 8, ["b"]), t("b", 8, ["a"])], { today: T })).toThrow("LOOP");
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk schedule", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let schedule: DeskSchedule, projects: DeskProjects, work: DeskWork;
  let owner: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  let pid: string, a: string, b: string, c: string, other: string;
  const now = new Date("2026-12-09T15:00:00Z");

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    schedule = new DeskSchedule(db.pool, org.orgId, () => now);
    projects = new DeskProjects(db.pool, org.orgId, () => now);
    work = new DeskWork(db.pool, org.orgId, () => now);
    const acme = randomUUID();
    const r = await org.commands.execute({
      key: "s-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    pid = randomUUID();
    await projects.create(sam, { id: pid, name: "Documents", status: "active" });
    const mk = async (title: string, inProject = true) => {
      const i = await work.create(sam, { id: randomUUID(), title });
      if (inProject) await projects.addItem(sam, pid, i.id);
      return i.id;
    };
    a = await mk("Capture"); b = await mk("Approve"); c = await mk("Pay"); other = await mk("Elsewhere", false);
  });
  afterAll(async () => { await db.drop(); });

  it("sets estimates and links, and works out the schedule", async () => {
    await schedule.setEstimate(sam, a, 8); await schedule.setEstimate(sam, b, 16); await schedule.setEstimate(sam, c, 8);
    await schedule.addLink(sam, b, a); await schedule.addLink(sam, c, b);
    await schedule.addLink(sam, c, b); // a retry adds nothing
    const s = await schedule.get(pid, sam);
    expect(s.tasks.map((t) => [t.title, t.startsOn, t.finishesOn, t.critical])).toEqual([
      ["Capture", "2026-12-09", "2026-12-09", true], ["Approve", "2026-12-10", "2026-12-11", true], ["Pay", "2026-12-14", "2026-12-14", true],
    ]);
    expect(s).toMatchObject({ releaseOn: "2026-12-14", baselineReleaseOn: null, shiftDays: 0, projectName: "Documents" });
    expect(s.because).toContain("run back to back");
    expect(s.tasks[2]!.dependsOn).toEqual([b]);
  });

  it("answers a what-if without saving anything", async () => {
    const s = await schedule.get(pid, sam, { itemId: b, days: 3 });
    expect(s).toMatchObject({ releaseOn: "2026-12-17", baselineReleaseOn: "2026-12-14", shiftDays: 3 });
    expect((await schedule.get(pid, sam)).releaseOn).toBe("2026-12-14");
    expect(await code(schedule.get(pid, sam, { itemId: b, days: 0 }))).toBe("BAD_INPUT");
    expect(await code(schedule.get(pid, sam, { itemId: other, days: 2 }))).toBe("NOT_FOUND");
  });

  it("refuses bad links and estimates", async () => {
    expect(await code(schedule.addLink(sam, a, a))).toBe("BAD_INPUT");
    expect(await code(schedule.addLink(sam, a, c))).toBe("BAD_INPUT"); // circle: c waits for b waits for a
    expect(await code(schedule.addLink(sam, a, other))).toBe("BAD_INPUT"); // other project
    expect(await code(schedule.addLink(sam, a, randomUUID()))).toBe("NOT_FOUND");
    expect(await code(schedule.setEstimate(sam, a, 0))).toBe("BAD_INPUT");
    expect(await code(schedule.setEstimate(sam, a, 1.5))).toBe("BAD_INPUT");
    expect(await code(schedule.setEstimate(sam, randomUUID(), 4))).toBe("NOT_FOUND");
    expect(await code(schedule.get(randomUUID(), sam))).toBe("NOT_FOUND");
  });

  it("holds the same-project rule in the database too", async () => {
    const err = await appTransaction(db.pool, org.orgId, async (cl) => {
      await cl.query("select set_config('app.desk_scope', 'staff', true)");
      await cl.query("insert into desk_work_dependency (org_id, item_id, depends_on_id, created_by) values ($1, $2, $3, $4)", [org.orgId, a, other, sam.id]);
    }).then(() => "ok", (e: Error) => e.message);
    expect(err).toContain("BAD_LINK");
  });

  it("clears links when work leaves the project, and removes links", async () => {
    await schedule.removeLink(sam, c, b);
    expect((await schedule.get(pid, sam)).tasks.find((t) => t.id === c)!.dependsOn).toEqual([]);
    await schedule.addLink(sam, b, a);
    await projects.removeItem(sam, pid, a);
    expect((await schedule.get(pid, sam)).tasks.find((t) => t.id === b)!.dependsOn).toEqual([]);
    await projects.addItem(sam, pid, a);
  });

  it("lets viewers read but not change, and keeps clients out", async () => {
    expect((await schedule.get(pid, val)).projectId).toBe(pid);
    expect(await code(schedule.setEstimate(val, a, 4))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(schedule.addLink(val, b, a))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(schedule.removeLink(val, b, a))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(schedule.get(pid, jo))).toBe("ROLE_NOT_ALLOWED");
  });

  it("shows no links to a client or unscoped session at the database", async () => {
    await schedule.addLink(sam, b, a);
    const count = (scope: string | null) => appTransaction(db.pool, org.orgId, async (cl) => {
      if (scope) await cl.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return Number((await cl.query("select count(*) as n from desk_work_dependency")).rows[0]!.n);
    }, { readOnly: true });
    expect(await count("staff")).toBeGreaterThan(0);
    expect(await count(null)).toBe(0);
    expect(await count(jo.partyId ?? "x")).toBe(0);
  });

  it("serves the routes", async () => {
    const api = createApi(auth, { secureCookies: false }, { schedule });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "sam@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const g = await api({ method: "GET", path: `/api/schedule/projects/${pid}`, headers: hc, query: { slip: b, days: "2" }, body: undefined });
    expect(g.status).toBe(200);
    expect((g.body as { shiftDays: number }).shiftDays).toBeGreaterThanOrEqual(0);
    expect((await api({ method: "POST", path: `/api/schedule/items/${a}/estimate`, headers: hc, body: { hours: 24 } })).status).toBe(200);
    expect((await api({ method: "POST", path: "/api/schedule/links", headers: hc, body: { itemId: c, dependsOnId: a } })).status).toBe(200);
    expect((await api({ method: "POST", path: "/api/schedule/links/remove", headers: hc, body: { itemId: c, dependsOnId: a } })).status).toBe(200);
    expect((await api({ method: "POST", path: "/api/schedule/links", headers: hc, body: { itemId: a, dependsOnId: a } })).status).toBe(400);
    expect((await api({ method: "GET", path: `/api/schedule/projects/${pid}`, headers: h, body: undefined })).status).toBe(401);
  });
});
