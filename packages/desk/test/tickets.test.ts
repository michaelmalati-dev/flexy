// Help tickets and the client chat. Most of these try to cross a line: a
// client reaching another company's tickets, a client seeing an internal note
// or the change history, a role writing what it may not. The last group goes
// past the desk code and tries the same things in the database directly.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskTickets, createApi, type ClientTicket, type DeskUser, type StaffTicket, type TicketDetail } from "../src";

const PW = "correct horse battery";
const HOUR = 3_600_000;
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}
const staffDetail = (d: TicketDetail) => { if (d.kind !== "staff") throw new Error("expected the team's view"); return d; };

describe.skipIf(!DATABASE_URL)("Taper Desk tickets", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let tickets: DeskTickets;
  let clock = new Date("2026-12-09T15:00:00Z");
  let acme: string, globex: string, archived: string, supplier: string;
  let owner: DeskUser, sam: DeskUser, val: DeskUser, gone: DeskUser;
  let jo: DeskUser, ann: DeskUser, cat: DeskUser, bob: DeskUser;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    acme = randomUUID(); globex = randomUUID(); archived = randomUUID(); supplier = randomUUID();
    let n = 0;
    const run = async (command: Parameters<typeof org.commands.execute>[0]["command"]) => {
      const r = await org.commands.execute({ key: `t-${n++}`, principalId: org.ids.michael!, command });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    };
    for (const [pid, name] of [[acme, "Acme Corp"], [globex, "Globex"], [archived, "Gone Co"]] as const) {
      await run({ type: "party.create", party: { id: pid, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } });
    }
    await db.owner.query("update party set archived = true where id = $1", [archived]);
    await db.owner.query("insert into party (id, org_id, name) values ($1, $2, 'Supplier Co')", [supplier, org.orgId]);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    gone = await auth.createUser({ email: "gone@taper.example", name: "Gone", role: "member", password: PW }, owner);
    await auth.disableUser(gone.id, owner, owner.id);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    ann = await auth.createUser({ email: "ann@acme.example", name: "Ann", role: "client_user", partyId: acme, password: PW }, owner);
    cat = await auth.createUser({ email: "cat@acme.example", name: "Cat", role: "client_viewer", partyId: acme, password: PW }, owner);
    bob = await auth.createUser({ email: "bob@globex.example", name: "Bob", role: "client_user", partyId: globex, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  const open = (by: DeskUser, subject: string, extra: Record<string, unknown> = {}) =>
    tickets.create(by, { id: randomUUID(), subject, body: `About: ${subject}`, ...extra });

  it("opens a client's ticket for their own company only, with the response targets", async () => {
    // Jo names Globex; the ticket is Acme's all the same.
    const t = await open(jo, "Login page is slow", { partyId: globex, priority: "high" }) as ClientTicket;
    expect(t).toMatchObject({ number: 1, status: "new", priority: "high", companyName: "Acme Corp", openedBy: "Jo" });
    // A client's answer carries no team fields.
    expect(Object.keys(t).sort()).toEqual(["companyName", "createdAt", "id", "inProgress", "number", "openedBy", "priority", "resolvedAt", "status", "subject", "updatedAt"]);
    const s = staffDetail(await tickets.get(t.id, owner)).ticket;
    expect(s.partyId).toBe(acme);
    // Business hours, 8 to 5 in Tulsa (decision 34). Opened Wednesday at 9 am: a reply by 1 pm, a fix
    // by 3 pm Friday (8 hours Wednesday, 9 Thursday, 7 Friday).
    expect(new Date(s.replyDueAt).getTime() - clock.getTime()).toBe(4 * HOUR);
    expect(s.fixDueAt).toBe("2026-12-11T21:00:00.000Z");
  });

  it("never lets a client reach another company's tickets", async () => {
    const t = await open(jo, "Acme only");
    const g = await open(bob, "Globex only");
    // Lists: own company only, whatever company the filter names.
    expect((await tickets.list(bob, { view: "all" })).map((x) => x.id)).toEqual([g.id]);
    expect((await tickets.list(bob, { view: "all", partyId: acme })).map((x) => x.id)).toEqual([g.id]);
    expect((await tickets.list(jo, { view: "all" })).every((x) => x.companyName === "Acme Corp")).toBe(true);
    // The other company's ticket reads as missing, for reading and writing alike.
    expect(await code(tickets.get(t.id, bob))).toBe("NOT_FOUND");
    expect(await code(tickets.addMessage(bob, t.id, { id: randomUUID(), body: "hi" }))).toBe("NOT_FOUND");
    expect(await code(tickets.get(g.id, jo))).toBe("NOT_FOUND");
    // And nothing was written to it.
    expect(staffDetail(await tickets.get(t.id, owner)).messages).toHaveLength(1);
  });

  it("keeps internal notes from the client, in the chat and in the list's order", async () => {
    const t = await open(jo, "Export fails");
    const before = ((await tickets.list(jo)).find((x) => x.id === t.id) as ClientTicket).updatedAt;
    clock = new Date(clock.getTime() + 60_000);
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Root cause is the CSV encoder; Acme is on the old plan", visibility: "internal" });
    const client = await tickets.get(t.id, jo);
    expect(client.kind).toBe("client");
    expect(client.messages.map((m) => m.body)).toEqual(["About: Export fails"]);
    expect(JSON.stringify(client)).not.toContain("CSV encoder");
    expect(client.messages[0]).not.toHaveProperty("visibility");
    // An internal note doesn't move the ticket in the client's list, but does in the team's.
    expect(((await tickets.list(jo)).find((x) => x.id === t.id) as ClientTicket).updatedAt).toBe(before);
    expect(((await tickets.list(owner)).find((x) => x.id === t.id) as StaffTicket).updatedAt).toBe(clock.toISOString());
    // The whole team sees it, a viewer included, marked internal.
    const team = staffDetail(await tickets.get(t.id, val));
    expect(team.messages.map((m) => [m.visibility, m.fromTeam])).toEqual([["client", false], ["internal", true]]);
    // An internal note is not a first response.
    expect(team.ticket.firstResponseAt).toBeNull();
    expect(team.ticket.status).toBe("new");
  });

  it("lets each role write only what it may", async () => {
    const t = await open(ann, "Two-factor codes");
    expect(await code(tickets.addMessage(jo, t.id, { id: randomUUID(), body: "x", visibility: "internal" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(tickets.addMessage(cat, t.id, { id: randomUUID(), body: "x" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(open(cat, "viewer ticket"))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(tickets.addMessage(val, t.id, { id: randomUUID(), body: "x" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(tickets.addMessage(val, t.id, { id: randomUUID(), body: "x", visibility: "internal" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(open(val, "viewer ticket", { partyId: acme }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(tickets.update(jo, t.id, { status: "closed" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(tickets.update(val, t.id, { status: "closed" }))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(tickets.targets(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(tickets.addMessage(ann, t.id, { id: randomUUID(), body: "x", visibility: "public" }))).toBe("BAD_INPUT");
    // A client viewer still reads their company's tickets.
    expect((await tickets.get(t.id, cat)).messages).toHaveLength(1);
  });

  it("moves the status with the chat and keeps the history from the client", async () => {
    const t = await open(jo, "Invoice PDF blank");
    clock = new Date(clock.getTime() + 30 * 60_000);
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Looking now." });
    let d = staffDetail(await tickets.get(t.id, owner));
    expect(d.ticket).toMatchObject({ status: "open", firstResponseAt: clock.toISOString(), replyOverdue: false });
    await tickets.update(sam, t.id, { status: "waiting_on_client" });
    await tickets.addMessage(jo, t.id, { id: randomUUID(), body: "Here is the file." });
    d = staffDetail(await tickets.get(t.id, owner));
    expect(d.ticket.status).toBe("open");
    expect(d.events.map((e) => [e.kind, e.from, e.to, e.actorName])).toEqual([
      ["status", "new", "open", "Sam"], ["status", "open", "waiting_on_client", "Sam"], ["status", "waiting_on_client", "open", "Jo"],
    ]);
    const client = await tickets.get(t.id, jo);
    expect(client).not.toHaveProperty("events");
    expect(client).not.toHaveProperty("team");
    // Resolved, then the client writes back: open again, resolved time cleared.
    await tickets.update(sam, t.id, { status: "resolved" });
    expect(staffDetail(await tickets.get(t.id, owner)).ticket.resolvedAt).not.toBeNull();
    await tickets.addMessage(jo, t.id, { id: randomUUID(), body: "Still blank." });
    d = staffDetail(await tickets.get(t.id, owner));
    expect([d.ticket.status, d.ticket.resolvedAt]).toEqual(["open", null]);
    expect(await code(tickets.update(sam, t.id, { status: "new" }))).toBe("BAD_INPUT");
  });

  it("refuses client-visible messages on a closed ticket, and still takes internal notes", async () => {
    const t = await open(jo, "Old question");
    await tickets.update(sam, t.id, { status: "closed" });
    expect(await code(tickets.addMessage(jo, t.id, { id: randomUUID(), body: "One more thing" }))).toBe("TICKET_CLOSED");
    expect(await code(tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Reply" }))).toBe("TICKET_CLOSED");
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Note for later", visibility: "internal" });
    expect((await tickets.list(jo, { view: "done" })).map((x) => x.id)).toContain(t.id);
    expect((await tickets.list(jo)).map((x) => x.id)).not.toContain(t.id);
  });

  it("adds nothing when the same request is sent twice, and refuses someone else's id", async () => {
    const tid = randomUUID();
    const first = await tickets.create(jo, { id: tid, subject: "Twice", body: "Sent twice" });
    const again = await tickets.create(jo, { id: tid, subject: "Twice", body: "Sent twice" });
    expect(again.number).toBe(first.number);
    expect(await code(tickets.create(ann, { id: tid, subject: "Mine", body: "x" }))).toBe("ID_TAKEN");
    // Bob can't see the ticket, and learns nothing but that the id is taken.
    expect(await code(tickets.create(bob, { id: tid, subject: "Mine", body: "x" }))).toBe("ID_TAKEN");
    expect(await code(tickets.create(sam, { id: tid, partyId: globex, subject: "Mine", body: "x" }))).toBe("ID_TAKEN");
    // Refused attempts don't use up ticket numbers.
    expect((await open(jo, "Next")).number).toBe(first.number + 1);

    const mid = randomUUID();
    await tickets.addMessage(jo, tid, { id: mid, body: "Once" });
    await tickets.addMessage(jo, tid, { id: mid, body: "Once" });
    expect((await tickets.get(tid, jo)).messages.map((m) => m.body)).toEqual(["Sent twice", "Once"]);
    expect(await code(tickets.addMessage(ann, tid, { id: mid, body: "Once" }))).toBe("ID_TAKEN");
    // An internal note's id, which the client can't see.
    const note = randomUUID();
    await tickets.addMessage(sam, tid, { id: note, body: "Private", visibility: "internal" });
    // A retry answers with what was stored, whatever the retry says.
    expect((await tickets.addMessage(sam, tid, { id: note, body: "Private", visibility: "client" })).visibility).toBe("internal");
    expect(await code(tickets.addMessage(jo, tid, { id: note, body: "Guess" }))).toBe("ID_TAKEN");
    expect(JSON.stringify(await tickets.get(tid, jo))).not.toContain("Private");
  });

  it("lets the team open a ticket for a customer, and only a customer", async () => {
    const t = await open(sam, "Called in: reset Ann's password", { partyId: acme }) as StaffTicket;
    expect(t).toMatchObject({ status: "open", openedBy: "Sam", replyOverdue: false });
    expect(t.firstResponseAt).not.toBeNull();
    expect((await tickets.get(t.id, jo)).messages[0]).toMatchObject({ fromTeam: true, authorName: "Sam" });
    for (const pid of [archived, supplier, randomUUID()]) expect(await code(open(sam, "x", { partyId: pid }))).toBe("UNKNOWN_COMPANY");
    expect(await code(open(sam, "x"))).toBe("BAD_INPUT");
    expect(await code(open(sam, " ", { partyId: acme }))).toBe("BAD_INPUT");
    expect(await code(tickets.create(sam, { id: "not-an-id", partyId: acme, subject: "x", body: "x" }))).toBe("BAD_INPUT");
  });

  it("assigns only active team logins who can reply, and records who changed what", async () => {
    const t = await open(jo, "Assign me");
    await tickets.update(owner, t.id, { assigneeId: sam.id });
    expect(await code(tickets.update(owner, t.id, { assigneeId: jo.id }))).toBe("BAD_INPUT");
    expect(await code(tickets.update(owner, t.id, { assigneeId: gone.id }))).toBe("BAD_INPUT");
    expect(await code(tickets.update(owner, t.id, { assigneeId: val.id }))).toBe("BAD_INPUT"); // viewers only read tickets
    expect((await tickets.list(sam, { mine: true })).map((x) => x.id)).toEqual([t.id]);
    await tickets.update(owner, t.id, { assigneeId: null });
    const d = staffDetail(await tickets.get(t.id, owner));
    expect(d.ticket.assigneeId).toBeNull();
    expect(d.events.map((e) => [e.kind, e.from, e.to])).toEqual([["assignee", null, "Sam"], ["assignee", "Sam", null]]);
    expect(d.team.map((m) => m.name)).toEqual(["Mike", "Sam"]);
  });

  it("works out overdue replies and fixes against the targets, and moves them with the priority", async () => {
    clock = new Date("2026-12-10T15:00:00Z"); // Thursday, 9 am in Tulsa
    const t = await open(jo, "Site down", { priority: "highest" });
    clock = new Date("2026-12-10T16:30:00Z"); // 10:30 am: the 1-hour reply target has passed, the 8-hour fix hasn't
    let s = staffDetail(await tickets.get(t.id, owner)).ticket;
    expect([s.replyOverdue, s.fixOverdue]).toEqual([true, false]);
    const row = (await tickets.targets(owner)).find((r) => r.priority === "highest")!;
    expect(row).toMatchObject({ replyHours: 1, fixHours: 8, open: 1, awaitingReply: 1, replyOverdue: 1, fixOverdue: 0 });
    // Lowered to low: the targets run from when it was opened.
    s = await tickets.update(owner, t.id, { priority: "low" });
    expect(s.replyOverdue).toBe(false);
    // 24 business hours from Thursday 9 am: 8 Thursday, 9 Friday, 7 Monday.
    expect(s.replyDueAt).toBe("2026-12-14T21:00:00.000Z");
    expect(s.fixDueAt).toBe("2027-01-05T21:00:00.000Z");
  });

  describe("in the database itself", () => {
    // Raw SQL as the application role with a given scope, bypassing the desk code.
    const asScope = <T>(scope: string | null, work: (q: (sql: string, p?: unknown[]) => Promise<Record<string, unknown>[]>) => Promise<T>) =>
      appTransaction(db.pool, org.orgId, async (c) => {
        if (scope) await c.query("select set_config('app.desk_scope', $1, true)", [scope]);
        return work(async (sql, p = []) => (await c.query(sql, p)).rows);
      });
    let t: ClientTicket;
    beforeAll(async () => {
      t = await open(jo, "DB checks") as ClientTicket;
      await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Internal only", visibility: "internal" });
      await tickets.update(sam, t.id, { status: "waiting_on_client" });
    });

    it("shows a client scope only its company's tickets and client-visible messages, and no history", async () => {
      await asScope(globex, async (q) => {
        expect((await q("select party_id from desk_ticket")).every((r) => r.party_id === globex)).toBe(true);
        expect(await q("select 1 from desk_ticket where id = $1", [t.id])).toHaveLength(0);
        expect(await q("select 1 from desk_ticket_message where ticket_id = $1", [t.id])).toHaveLength(0);
      });
      await asScope(acme, async (q) => {
        expect((await q("select visibility from desk_ticket_message where ticket_id = $1", [t.id])).map((r) => r.visibility)).toEqual(["client"]);
        expect(await q("select 1 from desk_ticket_event")).toHaveLength(0);
      });
      await asScope("staff", async (q) => {
        expect(await q("select 1 from desk_ticket_message where ticket_id = $1", [t.id])).toHaveLength(2);
      });
    });

    it("shows nothing when the scope isn't set", async () => {
      await asScope(null, async (q) => {
        expect(await q("select 1 from desk_ticket")).toHaveLength(0);
        expect(await q("select 1 from desk_ticket_message")).toHaveLength(0);
      });
    });

    it("refuses a client scope writing on another company's ticket or writing an internal note", async () => {
      const msg = (author: string, visibility: string, party: string) => [randomUUID(), org.orgId, t.id, party, author, visibility];
      const insert = "insert into desk_ticket_message (id, org_id, ticket_id, party_id, author_id, visibility, body) values ($1, $2, $3, $4, $5, $6, 'x')";
      // Globex scope on Acme's ticket, and Acme scope writing an internal note: both
      // layers refuse (the trigger first, then the policy, shown alone with a team author).
      expect(await code(asScope(globex, (q) => q(insert, msg(bob.id, "client", acme))))).toMatch(/DESK_SCOPE|row-level security/);
      expect(await code(asScope(globex, (q) => q(insert, msg(sam.id, "client", acme))))).toMatch(/DESK_SCOPE|row-level security/);
      expect(await code(asScope(acme, (q) => q(insert, msg(jo.id, "internal", acme))))).toMatch(/DESK_SCOPE|row-level security/);
      expect(await code(asScope(acme, (q) => q(insert, msg(sam.id, "internal", acme))))).toMatch(/DESK_SCOPE|row-level security/);
      // A client scope can't change another company's ticket either: no row matches.
      expect(await asScope(globex, (q) => q("update desk_ticket set status = 'closed', resolved_at = now() where id = $1 returning id", [t.id]))).toEqual([]);
      // Even with the team's scope, a client login can't author an internal note or write on another company's ticket.
      expect(await code(asScope("staff", (q) => q(insert, msg(jo.id, "internal", acme))))).toMatch(/DESK_SCOPE/);
      expect(await code(asScope("staff", (q) => q(insert, msg(bob.id, "client", acme))))).toMatch(/DESK_SCOPE/);
      // A message claiming another company than its ticket's.
      expect(await code(asScope("staff", (q) => q(insert, msg(sam.id, "client", globex))))).toMatch(/foreign key/);
      // Moving a ticket to another company isn't granted at all.
      expect(await code(asScope("staff", (q) => q("update desk_ticket set party_id = $1 where id = $2", [globex, t.id])))).toMatch(/permission denied/);
      // Assigning a client login is refused even with the team's scope.
      expect(await code(asScope("staff", (q) => q("update desk_ticket set assignee_id = $1 where id = $2", [jo.id, t.id])))).toMatch(/DESK_SCOPE/);
    });

    it("keeps the chat and the history append-only", async () => {
      expect(await code(asScope("staff", (q) => q("update desk_ticket_message set body = 'changed' where ticket_id = $1", [t.id])))).toMatch(/permission denied|APPEND_ONLY/);
      expect(await code(asScope("staff", (q) => q("delete from desk_ticket_message where ticket_id = $1", [t.id])))).toMatch(/permission denied|APPEND_ONLY/);
      expect(await code(db.owner.query("update desk_ticket_message set body = 'changed'"))).toMatch(/APPEND_ONLY/);
      expect(await code(db.owner.query("delete from desk_ticket_event"))).toMatch(/APPEND_ONLY/);
      expect(await code(db.owner.query("truncate desk_ticket_message cascade"))).toMatch(/APPEND_ONLY/);
    });
  });

  it("numbers tickets per company for clients, and keeps one number across companies for the team", async () => {
    const a = await tickets.create(jo, { id: randomUUID(), subject: "Numbering A", body: "x" }) as { id: string; number: number };
    const g = await tickets.create(bob, { id: randomUUID(), subject: "Numbering G", body: "x" }) as { id: string; number: number };
    const aStaff = (await tickets.list(owner, { view: "all" })).find((t) => t.id === a.id) as unknown as { number: number; clientNumber: number };
    const gStaff = (await tickets.list(owner, { view: "all" })).find((t) => t.id === g.id) as unknown as { number: number; clientNumber: number };
    // Each client's number counts only its own company's tickets.
    const acmeCount = (await tickets.list(jo, { view: "all" })).length, globexCount = (await tickets.list(bob, { view: "all" })).length;
    expect(a.number).toBe(acmeCount);
    expect(g.number).toBe(globexCount);
    expect(aStaff.clientNumber).toBe(a.number);
    expect(gStaff.clientNumber).toBe(g.number);
    // The team's numbers are one sequence across companies.
    expect(gStaff.number).toBe(aStaff.number + 1);
    expect((await tickets.list(jo, { view: "all" })).map((t) => t.number).sort((x, y) => x - y)).toEqual(Array.from({ length: acmeCount }, (_, i) => i + 1));
    // A client session reaches only its own company's counter.
    const seen = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", [acme]);
      return (await c.query("select party_id from desk_ticket_client_counter")).rows.map((r) => String(r.party_id));
    }, { readOnly: true });
    expect(seen).toEqual([acme]);
  });

  it("serves tickets through the API with the same lines", async () => {
    const api = createApi(auth, { secureCookies: false }, { tickets });
    const login = async (email: string) => {
      const r = await api({ method: "POST", path: "/api/sign-in", body: { email, password: PW }, headers: { host: "x", "content-type": "application/json" } });
      return (r.headers["set-cookie"] ?? "").split(";")[0]!;
    };
    const call = (cookie: string, method: string, path: string, body?: unknown, query?: Record<string, string>) =>
      api({ method, path, body, ...(query ? { query } : {}), headers: { host: "x", cookie, ...(body ? { "content-type": "application/json" } : {}) } });
    const joC = await login("jo@acme.example"), bobC = await login("bob@globex.example"), samC = await login("sam@taper.example");

    const id = randomUUID();
    const created = await call(joC, "POST", "/api/tickets", { id, subject: "From the portal", body: "Hello", partyId: globex });
    expect(created.status).toBe(201);
    expect((created.body as { ticket: ClientTicket }).ticket.companyName).toBe("Acme Corp");
    expect((await call(bobC, "GET", `/api/tickets/${id}`)).status).toBe(404);
    expect((await call(bobC, "POST", `/api/tickets/${id}/messages`, { id: randomUUID(), body: "hi" })).status).toBe(404);
    const bobList = (await call(bobC, "GET", "/api/tickets", undefined, { view: "all", company: acme })).body as { tickets: ClientTicket[] };
    expect(bobList.tickets.every((x) => x.companyName === "Globex")).toBe(true);

    expect((await call(samC, "POST", `/api/tickets/${id}/messages`, { id: randomUUID(), body: "Note", visibility: "internal" })).status).toBe(201);
    expect((await call(samC, "POST", `/api/tickets/${id}`, { status: "closed" })).status).toBe(200);
    const closed = await call(joC, "POST", `/api/tickets/${id}/messages`, { id: randomUUID(), body: "More" });
    expect([closed.status, (closed.body as { error: string }).error]).toEqual([409, "TICKET_CLOSED"]);
    const detail = (await call(joC, "GET", `/api/tickets/${id}`)).body as TicketDetail;
    expect(detail.kind).toBe("client");
    expect(JSON.stringify(detail)).not.toContain("Note");
    expect((await call(joC, "POST", `/api/tickets/${id}`, { status: "open" })).status).toBe(403);
    expect((await call(joC, "GET", "/api/tickets/targets")).status).toBe(403);
    expect((await call(samC, "GET", "/api/tickets/targets")).status).toBe(200);
    expect((await call(joC, "GET", "/api/tickets/not-a-ticket")).status).toBe(400);
  });
});
