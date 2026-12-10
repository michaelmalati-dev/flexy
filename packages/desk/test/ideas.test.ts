// Ideas: scoring, demand from tickets, who may decide, the story an approval adds,
// and the final states, in the code and in the database.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskIdeas, DeskTickets, DeskWork, createApi, ideaScore, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}
const input = (o: Record<string, unknown> = {}) => ({ id: randomUUID(), title: "Approve bills from a phone", problem: "Owners are in the field.", build: "Approve on a phone.", doneWhen: "A day of bills clears on a phone.", reach: 5, impact: 4, sure: 4, weeks: 2, ...o });

describe("ideaScore", () => {
  it("is reach x impact x sure over weeks, to one decimal", () => {
    expect(ideaScore(5, 4, 4, 2)).toBe(40);
    expect(ideaScore(5, 3, 2, 1)).toBe(30);
    expect(ideaScore(3, 4, 3, 2)).toBe(18);
    expect(ideaScore(3, 3, 5, 2)).toBe(22.5);
    expect(ideaScore(1, 1, 1, 3)).toBe(0.3);
  });
});

describe.skipIf(!DATABASE_URL)("Taper Desk ideas", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let ideas: DeskIdeas;
  let work: DeskWork;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser;
  const now = new Date("2026-12-09T15:00:00Z");

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    ideas = new DeskIdeas(db.pool, org.orgId, () => now);
    work = new DeskWork(db.pool, org.orgId, () => now);
    const tickets = new DeskTickets(db.pool, org.orgId, () => now);
    const acme = randomUUID(), harbor = randomUUID();
    for (const [i, [id, name]] of [[acme, "Acme Corp"], [harbor, "Harbor Dental"]].entries()) {
      const r = await org.commands.execute({
        key: `i-${i}`, principalId: org.ids.michael!,
        command: { type: "party.create", party: { id: id!, name: name!, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } },
      });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    }
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    const hal = await auth.createUser({ email: "hal@harbor.example", name: "Hal", role: "client_admin", partyId: harbor, password: PW }, owner);
    await tickets.create(jo, { id: randomUUID(), subject: "Approvals pile up", body: "Hello" }); // #1 Acme
    await tickets.create(jo, { id: randomUUID(), subject: "Approve from site", body: "Hello" }); // #2 Acme
    await tickets.create(hal, { id: randomUUID(), subject: "Text approvals?", body: "Hello" }); // #3 Harbor
  });
  afterAll(async () => { await db.drop(); });

  it("submits an idea, scores it and counts demand by ticket and by client", async () => {
    const i = input();
    const made = await ideas.create(sam, { ...i, ticketNumbers: [1, 2, 3] });
    expect(made.status).toBe("needs_decision");
    expect(made.score).toBe(40);
    expect(made.demand).toEqual({ tickets: 3, clients: 2 });
    expect(made.tickets.map((t) => t.company).sort()).toEqual(["Acme Corp", "Acme Corp", "Harbor Dental"]);
    expect(made.submittedByName).toBe("Sam");
    // A retry adds nothing; someone else's id is refused.
    expect((await ideas.create(sam, i)).id).toBe(made.id);
    expect(await code(ideas.create(priya, i))).toBe("ID_TAKEN");
    expect((await ideas.list(sam)).filter((x) => x.id === made.id)).toHaveLength(1);
  });

  it("checks the input", async () => {
    for (const bad of [{ title: " " }, { problem: "" }, { reach: 0 }, { impact: 6 }, { sure: 2.5 }, { weeks: 0 }, { weeks: 26 }, { weeks: 1.55 }, { ticketNumbers: [99] }, { id: "nope" }]) {
      expect(["BAD_INPUT", "NOT_FOUND"]).toContain(await code(ideas.create(sam, input(bad))));
    }
  });

  it("edits with a version check, and links or unlinks tickets", async () => {
    const made = await ideas.create(sam, input({ title: "Edit me" }));
    const edited = await ideas.update(sam, made.id, { ...input({ title: "Edited", weeks: 4 }), expectedVersion: made.version });
    expect(edited.title).toBe("Edited");
    expect(edited.score).toBe(20);
    expect(await code(ideas.update(sam, made.id, { ...input(), expectedVersion: made.version }))).toBe("VERSION_STALE");
    const linked = await ideas.setTickets(sam, made.id, { add: [1, 3] });
    expect(linked.demand).toEqual({ tickets: 2, clients: 2 });
    expect((await ideas.setTickets(sam, made.id, { add: [1], remove: [3] })).demand).toEqual({ tickets: 1, clients: 1 });
  });

  it("lets only partners and owners decide, never on their own idea", async () => {
    const mine = await ideas.create(priya, input({ title: "Priya's idea" }));
    const other = await ideas.create(sam, input({ title: "Sam's idea" }));
    expect(await code(ideas.decide(sam, other.id, { decision: "approve" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(ideas.decide(val, other.id, { decision: "approve" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(ideas.decide(priya, mine.id, { decision: "approve" }))).toBe("SELF_CHANGE");
    expect(await code(ideas.decide(priya, other.id, { decision: "maybe" }))).toBe("BAD_INPUT");
    expect(await code(ideas.decide(priya, other.id, { decision: "decline" }))).toBe("BAD_INPUT"); // a reason is needed
    expect((await ideas.decide(owner, mine.id, { decision: "park", note: "After banking" })).status).toBe("parked");
  });

  it("approving adds a backlog story in the same step, and is final", async () => {
    const made = await ideas.create(sam, input({ title: "Statements", weeks: 1.5 }));
    const a = await ideas.decide(priya, made.id, { decision: "approve" });
    expect(a.status).toBe("approved");
    expect(a.decidedByName).toBe("Priya");
    expect(a.workItemNumber).toBeGreaterThan(0);
    const item = (await work.list(priya, { sprint: "backlog" })).find((w) => w.number === a.workItemNumber)!;
    expect(item.title).toBe("Statements");
    expect(item.kind).toBe("story");
    expect(await code(ideas.update(sam, made.id, input()))).toBe("IDEA_DECIDED");
    expect(await code(ideas.setTickets(sam, made.id, { add: [1] }))).toBe("IDEA_DECIDED");
    expect(await code(ideas.decide(owner, made.id, { decision: "decline", note: "x" }))).toBe("IDEA_DECIDED");
    // The same decision again changes nothing and adds no second story.
    const again = await ideas.decide(priya, made.id, { decision: "approve" });
    expect(again.workItemNumber).toBe(a.workItemNumber);
  });

  it("parks, then decides later; declining needs a reason", async () => {
    const made = await ideas.create(sam, input({ title: "Later" }));
    expect((await ideas.decide(priya, made.id, { decision: "park" })).status).toBe("parked");
    const d = await ideas.decide(owner, made.id, { decision: "decline", note: "Not this year." });
    expect(d.status).toBe("declined");
    expect(d.decisionNote).toBe("Not this year.");
    expect((await ideas.list(sam, { status: "declined" })).map((x) => x.id)).toContain(made.id);
    expect(await code(ideas.list(sam, { status: "nope" }))).toBe("BAD_INPUT");
  });

  it("sorts by score and hides ideas from viewers' edits and from clients", async () => {
    const all = await ideas.list(val);
    expect(all.map((x) => x.score)).toEqual([...all.map((x) => x.score)].sort((a, b) => b - a));
    expect(await code(ideas.create(val, input()))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(ideas.list(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(ideas.get(jo, randomUUID()))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(ideas.get(sam, randomUUID()))).toBe("NOT_FOUND");
  });

  it("holds the rules in the database too", async () => {
    const made = await ideas.create(sam, input({ title: "DB rules" }));
    const run = (sql: string, params: unknown[], scope: string | null = "staff") => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return c.query(sql, params);
    }).then(() => "ok", (e: Error) => e.message);
    // Deciding on your own idea is refused by a check.
    expect(await run("update desk_idea set status = 'parked', decided_by = submitted_by, decided_at = now() where id = $1", [made.id])).toContain("check");
    // Approved is final.
    const done = await ideas.decide(priya, (await ideas.create(sam, input({ title: "Final" }))).id, { decision: "approve" });
    expect(await run("update desk_idea set title = 'changed' where id = $1", [done.id])).toContain("IDEA_DECIDED");
    // A client scope and an unset scope see nothing.
    const count = (scope: string | null) => appTransaction(db.pool, org.orgId, async (c) => {
      if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
      return Number((await c.query("select count(*) as n from desk_idea")).rows[0]!.n);
    }, { readOnly: true });
    expect(await count("staff")).toBeGreaterThan(0);
    expect(await count(null)).toBe(0);
    expect(await count(jo.partyId ?? "x")).toBe(0);
  });

  it("serves the routes", async () => {
    const api = createApi(auth, { secureCookies: false }, { ideas });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "priya@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const body = input({ title: "Via API" });
    const made = await api({ method: "POST", path: "/api/ideas", headers: hc, body: { ...body, ticketNumbers: [1] } });
    expect(made.status).toBe(200);
    const mid = (made.body as { idea: { id: string } }).idea.id;
    expect((await api({ method: "GET", path: `/api/ideas/${mid}`, headers: hc, body: undefined })).status).toBe(200);
    expect(((await api({ method: "GET", path: "/api/ideas", headers: hc, query: { status: "needs_decision" }, body: undefined })).body as { ideas: unknown[] }).ideas.length).toBeGreaterThan(0);
    expect((await api({ method: "POST", path: `/api/ideas/${mid}/tickets`, headers: hc, body: { add: [2] } })).status).toBe(200);
    expect((await api({ method: "POST", path: `/api/ideas/${mid}/decide`, headers: hc, body: { decision: "approve" } })).status).toBe(409); // own idea
    const sj = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "mike@taper.example", password: PW } });
    const ho = { ...h, cookie: String(sj.headers["set-cookie"]).split(";")[0]! };
    expect((await api({ method: "POST", path: `/api/ideas/${mid}/decide`, headers: ho, body: { decision: "approve" } })).status).toBe(200);
    expect((await api({ method: "POST", path: `/api/ideas/${mid}`, headers: ho, body })).status).toBe(409);
    expect((await api({ method: "GET", path: "/api/ideas", headers: h, body: undefined })).status).toBe(401);
  });
});
