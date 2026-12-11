// B4 slice 5: Projects, a project's page and the Schedule as the canvas draws
// them. A project's code (decision 41) is optional and names one project; the
// list carries the team on its work, hours a week for six weeks and overdue
// work; the page carries its tasks with milestones and estimates, its activity,
// and its money only for those who see everyone's time (decision 9).

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskMilestones, DeskProjects, DeskSchedule, DeskTime, DeskWork, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe.skipIf(!DATABASE_URL)("Projects, B4 slice 5", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let projects: DeskProjects, work: DeskWork, time: DeskTime, ms: DeskMilestones, schedule: DeskSchedule;
  let acme: string;
  let owner: DeskUser, sam: DeskUser, val: DeskUser;
  const now = new Date("2026-12-09T15:00:00Z");
  const pDocs = randomUUID(), pBank = randomUUID();

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    projects = new DeskProjects(db.pool, org.orgId, () => now);
    work = new DeskWork(db.pool, org.orgId, () => now);
    time = new DeskTime(db.pool, org.orgId, () => now);
    ms = new DeskMilestones(db.pool, org.orgId, () => now);
    schedule = new DeskSchedule(db.pool, org.orgId, () => now);
    acme = randomUUID();
    const r = await org.commands.execute({ key: "p-1", principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("keeps a project code: optional, short, and naming one project whatever the case", async () => {
    expect((await projects.create(sam, { id: pDocs, name: "Documents and payments", code: "M2", partyId: acme, status: "active", targetOn: "2027-02-01", budgetHours: 200 })).code).toBe("M2");
    expect(await code(projects.create(sam, { id: randomUUID(), name: "Other", code: "m2" }))).toBe("BAD_INPUT");
    expect(await code(projects.create(sam, { id: randomUUID(), name: "Bad", code: "M 2" }))).toBe("BAD_INPUT");
    expect(await code(projects.create(sam, { id: randomUUID(), name: "Long", code: "ABCDEFGHIJKLM" }))).toBe("BAD_INPUT");
    expect((await projects.create(sam, { id: pBank, name: "Banking", status: "planned" })).code).toBeNull();
    expect((await projects.update(sam, pBank, { code: "M4" })).code).toBe("M4");
    expect(await code(projects.update(sam, pBank, { code: "m2" }))).toBe("BAD_INPUT");
    expect((await projects.update(sam, pDocs, { code: "m2" })).code).toBe("m2"); // its own code in another case
    expect((await projects.update(sam, pDocs, { code: "M2" })).code).toBe("M2");
    expect((await projects.update(sam, pBank, { code: "" })).code).toBeNull();
    expect(await code(projects.update(val, pDocs, { code: "X" }))).toBe("ROLE_NOT_ALLOWED");
  });

  it("lists the team on a project's work, its hours a week and its overdue work", async () => {
    const a = await work.create(sam, { id: randomUUID(), title: "Capture bills", assigneeId: sam.id });
    const b = await work.create(sam, { id: randomUUID(), title: "Approve a bill", assigneeId: owner.id });
    await projects.addItem(sam, pDocs, a.id);
    await projects.addItem(sam, pDocs, b.id);
    await schedule.setEstimate(sam, a.id, 12);
    await ms.create(sam, pDocs, { id: randomUUID(), name: "Bills in", dueOn: "2026-12-04", itemIds: [a.id] });
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-12-08", minutes: 90, workItemId: a.id });
    await time.addEntry(sam, { id: randomUUID(), workDate: "2026-11-25", minutes: 60, workItemId: a.id });
    const p = (await projects.list(val, { status: "active" })).find((x) => x.id === pDocs)!;
    expect(p.team.map((t) => t.name)).toEqual(["Mike", "Sam"]);
    expect(p.weeklyHours).toEqual([0, 0, 0, 1, 0, 1.5]); // Nov 25 is two weeks back, Dec 8 this week
    expect(p.overdueItems).toBe(1);
  });

  it("gives the page its tasks with milestone and estimate, and its activity", async () => {
    const d = await projects.get(pDocs, val);
    const cap = d.items.find((i) => i.title === "Capture bills")!;
    expect(cap).toMatchObject({ estimateHours: 12, assigneeId: sam.id, doneOn: null });
    expect(cap.milestoneId).not.toBeNull();
    await work.update(sam, cap.id, { status: "done" });
    const after = await projects.get(pDocs, val);
    expect(after.items.find((i) => i.id === cap.id)!.doneOn).toBe("2026-12-09");
    expect(after.activity[0]).toMatchObject({ actorName: "Sam", itemTitle: "Capture bills", kind: "status", to: "done" });
  });

  it("shows the money only to those who see everyone's time, valued at cost and the client's rate", async () => {
    expect((await projects.get(pDocs, sam)).money).toBeNull();
    expect((await projects.get(pDocs, val)).money).toBeNull();
    const m = (await projects.get(pDocs, owner)).money!;
    expect(m.minutes).toBe(150);
    expect(m.costCents).toBe(22500); // 2.5 h at $90
    expect(m.budgetCostCents).toBe(200 * 9000);
    // The entries were logged as internal time on a work item (no customer), so no client value.
    expect(m.valueCents).toBe(0);
    expect((await projects.get(pBank, owner)).money!.valueCents).toBeNull(); // an internal project
  });
});
