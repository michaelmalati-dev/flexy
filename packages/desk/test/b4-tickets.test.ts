// B4 slice 3: Help tickets and the ticket page. What the team's list and page
// now carry (the linked dev work behind "Escalated" and "In dev", the
// customer's ticket counts), "Escalate to dev" and its Undo, and that a client
// sees none of it. Ticket keys read HELP-n for the team (decision 45).

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskTickets, DeskWork, createApi, type DeskUser, type StaffTicket, type TicketDetail } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}
const staff = (d: TicketDetail) => { if (d.kind !== "staff") throw new Error("expected the team's view"); return d; };

describe.skipIf(!DATABASE_URL)("Help tickets and the ticket page, B4 slice 3", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let tickets: DeskTickets;
  let work: DeskWork;
  let clock = new Date("2026-12-09T15:00:00Z");
  let acme: string, globex: string;
  let owner: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser, bob: DeskUser;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    work = new DeskWork(db.pool, org.orgId, () => clock);
    acme = randomUUID(); globex = randomUUID();
    let n = 0;
    for (const [pid, name] of [[acme, "Acme Corp"], [globex, "Globex"]] as const) {
      const r = await org.commands.execute({ key: `p-${n++}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: pid, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    }
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    bob = await auth.createUser({ email: "bob@globex.example", name: "Bob", role: "client_user", partyId: globex, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  const find = async (id: string) => (await tickets.list(owner, { view: "all" }) as StaffTicket[]).find((t) => t.id === id)!;
  // A client's answer carries its company's own number; work links by the team's (decision 33), so read the team's view.
  const open = async (by: DeskUser, subject: string) => find((await tickets.create(by, { id: randomUUID(), subject, body: `About: ${subject}` })).id);

  it("counts a ticket's linked dev work: escalated while to do, in dev once someone works it, and done", async () => {
    const t = await open(jo, "Sales tax looks wrong");
    expect(await find(t.id)).toMatchObject({ devOpen: 0, devActive: 0, devDone: 0 });

    const item = await work.create(sam, { id: randomUUID(), title: t.subject, kind: "bug", ticketNumber: t.number });
    expect(item.ticketNumber).toBe(t.number);
    expect(await find(t.id)).toMatchObject({ devOpen: 1, devActive: 0, devDone: 0 });

    const sprint = await work.createSprint(sam, { id: randomUUID(), name: "Sprint 1", startsOn: "2026-12-07", endsOn: "2026-12-18" });
    await work.update(sam, item.id, { sprintId: sprint.id, status: "in_progress" });
    expect(await find(t.id)).toMatchObject({ devOpen: 1, devActive: 1 });
    await work.update(sam, item.id, { status: "done" });
    expect(await find(t.id)).toMatchObject({ devOpen: 0, devActive: 0, devDone: 1 });

    const d = staff(await tickets.get(t.id, owner));
    expect(d.work).toEqual([{ id: item.id, number: item.number, title: "Sales tax looks wrong", kind: "bug", status: "done" }]);
  });

  it("gives the ticket page the company's open tickets and its last 90 days, with how many went to dev", async () => {
    clock = new Date("2026-08-01T15:00:00Z");
    const old = await open(bob, "An old question");
    clock = new Date("2026-12-09T15:00:00Z");
    await tickets.update(owner, old.id, { status: "resolved" });
    const a = await open(bob, "Can't sign in");
    const b = await open(bob, "Export to Excel");
    await work.create(sam, { id: randomUUID(), title: "Export", ticketNumber: b.number });
    const d = staff(await tickets.get(a.id, sam));
    expect(d.customer).toMatchObject({ id: globex, name: "Globex", openTickets: 2, last90: 2, last90Escalated: 1 });
  });

  it("Escalate to dev's Undo unlinks the work item, keeps it, and records who did it", async () => {
    const t = await open(jo, "Bank feed shows duplicate lines");
    const item = await work.create(sam, { id: randomUUID(), title: t.subject, kind: "bug", ticketNumber: t.number });

    // Another ticket's id is refused: a stale page can't unlink someone else's link.
    const other = await open(jo, "Another thing");
    expect(await code(work.unlinkTicket(sam, item.id, other.id))).toBe("BAD_INPUT");
    // A viewer and a client may not.
    expect(await code(work.unlinkTicket(val, item.id, t.id))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(work.unlinkTicket(jo, item.id, t.id))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(work.unlinkTicket(sam, item.id, "not-an-id"))).toBe("BAD_INPUT");
    expect(await code(work.unlinkTicket(sam, randomUUID(), t.id))).toBe("NOT_FOUND");

    const after = await work.unlinkTicket(sam, item.id, t.id);
    expect(after).toMatchObject({ id: item.id, ticketId: null, ticketNumber: null, title: t.subject });
    expect(staff(await tickets.get(t.id, sam)).work).toEqual([]);
    expect(await find(t.id)).toMatchObject({ devOpen: 0 });
    const events = (await work.get(item.id, owner)).events;
    expect(events.at(-1)).toMatchObject({ kind: "ticket", actorName: "Sam", from: `HELP-${t.number}`, to: null });

    // Again: nothing changes and nothing more is recorded.
    await work.unlinkTicket(sam, item.id, t.id);
    expect((await work.get(item.id, owner)).events).toHaveLength(events.length);
  });

  it("names a missing ticket HELP-n for the team", async () => {
    await expect(work.create(sam, { id: randomUUID(), title: "x", ticketNumber: 9999 })).rejects.toThrow("No ticket HELP-9999.");
  });

  it("shows a client none of the dev work or the customer counts", async () => {
    const t = await open(jo, "Client view check");
    await work.create(sam, { id: randomUUID(), title: t.subject, ticketNumber: t.number });
    const mine = await tickets.list(jo, { view: "all" });
    expect(mine.length).toBeGreaterThan(0);
    for (const x of mine) {
      expect(Object.keys(x)).not.toContain("devOpen");
      expect(Object.keys(x)).not.toContain("clientNumber");
    }
    const d = await tickets.get(t.id, jo);
    expect(d.kind).toBe("client");
    expect(Object.keys(d)).not.toContain("work");
    expect(Object.keys(d)).not.toContain("customer");
  });

  it("serves Undo over the API to those who may change work", async () => {
    const t = await open(jo, "API undo");
    const item = await work.create(sam, { id: randomUUID(), title: t.subject, ticketNumber: t.number });
    const api = createApi(auth, { secureCookies: false }, { tickets, work });
    const session = async (email: string) => {
      const login = await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } });
      const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
      return (path: string, body: unknown) => api({ method: "POST", path, body, headers: { host: "x", cookie, "content-type": "application/json" } });
    };
    expect((await (await session("val@taper.example"))(`/api/work/items/${item.id}/unlink-ticket`, { ticketId: t.id })).status).toBe(403);
    const r = await (await session("sam@taper.example"))(`/api/work/items/${item.id}/unlink-ticket`, { ticketId: t.id });
    expect(r.status).toBe(200);
    expect((r.body as { item: { ticketId: string | null } }).item.ticketId).toBeNull();
  });
  // B4 midpoint QA (Low): a ticket could be escalated twice, from a second tab or by a second person.
  it("refuses a second escalation while an open work item is linked, over the API with 409", async () => {
    const t = await open(jo, "Escalate twice");
    const api = createApi(auth, { secureCookies: false }, { tickets, work });
    const login = await api({ method: "POST", path: "/api/sign-in", body: { email: "sam@taper.example", password: PW }, headers: { host: "x", "content-type": "application/json" } });
    const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
    const post = (body: unknown) => api({ method: "POST", path: "/api/work/items", body, headers: { host: "x", cookie, "content-type": "application/json" } });

    const first = await post({ id: randomUUID(), title: t.subject, kind: "bug", ticketNumber: t.number });
    expect(first.status).toBe(201);
    const firstItem = (first.body as { item: { id: string; number: number } }).item;
    // A retry of the same request is still the same item, not a conflict.
    expect((await post({ id: firstItem.id, title: t.subject, kind: "bug", ticketNumber: t.number })).status).toBe(201);
    const again = await post({ id: randomUUID(), title: t.subject, kind: "bug", ticketNumber: t.number });
    expect(again.status).toBe(409);
    expect((again.body as { message: string }).message).toBe(`HELP-${t.number} is already escalated to TD-${firstItem.number}.`);
    // Another team member is refused too, and the ticket still has one linked item.
    expect(await code(work.create(owner, { id: randomUUID(), title: "x", ticketNumber: t.number }))).toBe("TICKET_ESCALATED");
    expect(staff(await tickets.get(t.id, sam)).work).toHaveLength(1);

    // Two at once: exactly one wins.
    const t2 = await open(jo, "Escalate twice at once");
    const both = await Promise.all([1, 2].map(() => code(work.create(sam, { id: randomUUID(), title: t2.subject, ticketNumber: t2.number }))));
    expect(both.sort()).toEqual(["TICKET_ESCALATED", "resolved"]);

    // Once the linked work is done, or after Undo, the ticket can be escalated again.
    await work.update(sam, firstItem.id, { status: "done" });
    expect((await post({ id: randomUUID(), title: t.subject, kind: "bug", ticketNumber: t.number })).status).toBe(201);
    const t3 = await open(jo, "Undo then escalate");
    const linked = await work.create(sam, { id: randomUUID(), title: t3.subject, ticketNumber: t3.number });
    await work.unlinkTicket(sam, linked.id, t3.id);
    expect(await code(work.create(sam, { id: randomUUID(), title: t3.subject, ticketNumber: t3.number }))).toBe("resolved");
  });
});
