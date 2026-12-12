// B4 slice 11: what a client reads. The "Fix in progress" step is one yes or no
// from linked work the client can't otherwise see; the portal header's company
// name comes with /api/me; a client's page carries no internal note, no team
// ticket number and no HELP-n.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskTickets, DeskWork, createApi, type DeskUser, type StaffTicket } from "../src";

const PW = "correct horse battery";

describe.skipIf(!DATABASE_URL)("the client's portal, B4 slice 11", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let tickets: DeskTickets;
  let work: DeskWork;
  let acme: string, globex: string;
  let owner: DeskUser, sam: DeskUser, jo: DeskUser, bob: DeskUser;
  const sprint = randomUUID();

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    tickets = new DeskTickets(db.pool, org.orgId);
    work = new DeskWork(db.pool, org.orgId);
    acme = randomUUID(); globex = randomUUID();
    let n = 0;
    for (const [pid, name] of [[acme, "Acme Corp"], [globex, "Globex"]] as const) {
      const r = await org.commands.execute({ key: `p-${n++}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: pid, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    }
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    bob = await auth.createUser({ email: "bob@globex.example", name: "Bob", role: "client_user", partyId: globex, password: PW }, owner);
  });
  beforeAll(async () => {
    await work.createSprint(sam, { id: sprint, name: "Sprint 1", startsOn: "2026-12-07", endsOn: "2026-12-20" });
    await work.startSprint(sam, sprint);
  });
  afterAll(async () => { await db.drop(); });

  it("tells a client its request is being worked on only while linked work is in progress or review", async () => {
    const t = await tickets.create(jo, { id: randomUUID(), subject: "Blank PDFs", body: "Help" });
    const staffRow = (await tickets.list(owner, { view: "all" }) as StaffTicket[]).find((x) => x.id === t.id)!;
    expect(await tickets.get(t.id, jo).then((d) => d.ticket.inProgress)).toBe(false);
    const item = await work.create(sam, { id: randomUUID(), title: "Fix PDFs", kind: "bug", ticketNumber: staffRow.number });
    // Linked but still to do: not yet.
    expect(await tickets.get(t.id, jo).then((d) => d.ticket.inProgress)).toBe(false);
    await work.update(sam, item.id, { sprintId: sprint, status: "in_progress" });
    expect(await tickets.get(t.id, jo).then((d) => d.ticket.inProgress)).toBe(true);
    expect((await tickets.list(jo, { view: "all" })).find((x) => x.id === t.id)!.inProgress).toBe(true);
    await work.update(sam, item.id, { status: "done" });
    expect(await tickets.get(t.id, jo).then((d) => d.ticket.inProgress)).toBe(false);
  });

  it("never lets one company learn of another's work through that flag, and adds no other work detail", async () => {
    const t = await tickets.create(bob, { id: randomUUID(), subject: "Export", body: "Help" });
    const staffRow = (await tickets.list(owner, { view: "all" }) as StaffTicket[]).find((x) => x.id === t.id)!;
    const item = await work.create(sam, { id: randomUUID(), title: "Fix export", kind: "bug", ticketNumber: staffRow.number });
    await work.update(sam, item.id, { sprintId: sprint, status: "review" });
    expect((await tickets.list(jo, { view: "all" })).map((x) => x.subject)).not.toContain("Export");
    const seen = await tickets.get(t.id, bob);
    expect(seen.ticket.inProgress).toBe(true);
    const keys = Object.keys(seen.ticket);
    for (const secret of ["devOpen", "devActive", "devDone", "assigneeName", "replyDueAt", "fixDueAt", "partyId", "clientNumber"]) expect(keys).not.toContain(secret);
    expect(JSON.stringify(seen)).not.toMatch(/HELP-|TD-|Fix export/);
  });

  it("shows a client its own number, never the team's, and no internal note", async () => {
    const t = await tickets.create(jo, { id: randomUUID(), subject: "Numbers", body: "Hi" });
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Private thought", visibility: "internal" });
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Hello Jo", visibility: "client" });
    const d = await tickets.get(t.id, jo);
    expect(d.messages.map((m) => m.body)).toEqual(["Hi", "Hello Jo"]);
    const staffRow = (await tickets.list(owner, { view: "all" }) as StaffTicket[]).find((x) => x.id === t.id)!;
    expect(d.ticket.number).toBe(staffRow.clientNumber);
  });

  it("returns the company's name with the sign-in and /api/me for a client, and null for the team", async () => {
    const api = createApi(auth, { secureCookies: false }, { tickets });
    const post = (path: string, body: unknown) => api({ method: "POST", path, headers: { host: "desk.example", origin: "http://desk.example", "content-type": "application/json" }, body });
    const signIn = async (email: string) => {
      const r = await post("/api/sign-in", { email, password: PW });
      expect(r.status).toBe(200);
      return { body: r.body as { company: string | null }, cookie: String(r.headers?.["set-cookie"] ?? "").split(";")[0]! };
    };
    const client = await signIn("jo@acme.example");
    expect(client.body.company).toBe("Acme Corp");
    const me = await api({ method: "GET", path: "/api/me", headers: { host: "desk.example", cookie: client.cookie }, body: undefined });
    expect((me.body as { company: string | null }).company).toBe("Acme Corp");
    expect((await signIn("mike@taper.example")).body.company).toBeNull();
  });
});
