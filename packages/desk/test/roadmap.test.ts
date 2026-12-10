// Roadmap: projects on one timeline with the schedule's forecast against the target.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskProjects, DeskRoadmap, DeskSchedule, DeskWork, createApi, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk roadmap", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let roadmap: DeskRoadmap;
  let owner: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  const now = new Date("2026-12-09T15:00:00Z"); // Wednesday

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    roadmap = new DeskRoadmap(db.pool, org.orgId, () => now);
    const projects = new DeskProjects(db.pool, org.orgId, () => now);
    const work = new DeskWork(db.pool, org.orgId, () => now);
    const schedule = new DeskSchedule(db.pool, org.orgId, () => now);
    const acme = randomUUID();
    const r = await org.commands.execute({
      key: "r-1", principalId: org.ids.michael!,
      command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
    });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);

    // Banking: 10 days of work (80 hours) starting today, target one week out, so it forecasts late.
    const banking = randomUUID();
    await projects.create(sam, { id: banking, name: "Banking", status: "active", startsOn: "2026-12-09", targetOn: "2026-12-16" });
    const it1 = await work.create(sam, { id: randomUUID(), title: "Feeds" });
    await projects.addItem(sam, banking, it1.id);
    await schedule.setEstimate(sam, it1.id, 80);
    // Documents: easy and early; Payments: planned, no dates; Done one is left out.
    const docs = randomUUID();
    await projects.create(sam, { id: docs, name: "Documents", status: "active", startsOn: "2026-12-01", targetOn: "2027-03-01" });
    const it2 = await work.create(sam, { id: randomUUID(), title: "Templates" });
    await projects.addItem(sam, docs, it2.id);
    await schedule.setEstimate(sam, it2.id, 8);
    await projects.create(sam, { id: randomUUID(), name: "Payments", status: "planned" });
    await projects.create(sam, { id: randomUUID(), name: "Old", status: "done", targetOn: "2026-06-01" });
  });
  afterAll(async () => { await db.drop(); });

  it("lists active and planned projects with forecast against target", async () => {
    const r = await roadmap.get(val);
    expect(r.projects.map((p) => p.name)).toEqual(["Documents", "Banking", "Payments"]); // by start date, undated last; done is left out
    const banking = r.projects.find((p) => p.name === "Banking")!;
    expect(banking.forecastOn).toBe("2026-12-22"); // ten working days from Wed Dec 9
    expect(banking.daysLate).toBe(6);
    const docs = r.projects.find((p) => p.name === "Documents")!;
    expect(docs.daysLate!).toBeLessThan(0);
    const planned = r.projects.find((p) => p.name === "Payments")!;
    expect(planned.forecastOn).toBeNull();
    expect(planned.daysLate).toBeNull();
    expect(planned.because).toBe("No dates and no open work yet.");
    expect(r.lateCount).toBe(1);
    expect(r.latestTarget).toBe("2027-03-01");
    expect(r.today).toBe("2026-12-09");
    expect(r.from <= "2026-12-01").toBe(true);
    expect(r.to >= "2027-03-01").toBe(true);
  });

  it("is for the team only", async () => {
    expect(await code(roadmap.get(jo))).toBe("ROLE_NOT_ALLOWED");
    const api = createApi(auth, { secureCookies: false }, { roadmap });
    const h = { host: "x", "content-type": "application/json" };
    expect((await api({ method: "GET", path: "/api/roadmap", headers: h, body: undefined })).status).toBe(401);
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "val@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const res = await api({ method: "GET", path: "/api/roadmap", headers: hc, body: undefined });
    expect(res.status).toBe(200);
    expect((res.body as { projects: unknown[] }).projects).toHaveLength(3);
    const sc = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "jo@acme.example", password: PW } });
    expect((await api({ method: "GET", path: "/api/roadmap", headers: { ...h, cookie: String(sc.headers["set-cookie"]).split(";")[0]! }, body: undefined })).status).toBe(403);
  });
});
