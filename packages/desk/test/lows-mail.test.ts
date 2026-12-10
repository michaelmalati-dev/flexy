// QA round 2, Lows (tickets and email): tickets the team opens for a client
// don't use up the client's hourly allowance; a team reply on such a ticket
// tells the company's client admins; links go to the ticket or update, once,
// and only to a proper http(s) site address.

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskTickets, mailText, queueMail, siteUrl, siteUrlProblem, type DeskUser } from "../src";

const PW = "correct horse battery";
const SITE = "https://desk.taper.example";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}
const before = process.env.DESK_SITE_URL;
afterEach(() => { if (before === undefined) delete process.env.DESK_SITE_URL; else process.env.DESK_SITE_URL = before; });

describe("the site address in emails", () => {
  it("is only ever an http(s) address", () => {
    expect(siteUrlProblem("https://desk.taper.example/")).toBeNull();
    expect(siteUrlProblem("http://localhost:5173")).toBeNull();
    for (const bad of ["desk.taper.example", "javascript:alert(1)", "https://x.example/?a=1", "https://u:p@x.example"]) expect(siteUrlProblem(bad), bad).not.toBeNull();
    process.env.DESK_SITE_URL = "javascript:alert(1)";
    expect(siteUrl()).toBeNull();
    const m = mailText.updatePublished({ id: "u1", weekStart: "2026-12-07", summary: null, by: "Mike" });
    expect(m.body).not.toMatch(/javascript/);
  });

  it("links each email to its ticket, update or the support portal, once", async () => {
    process.env.DESK_SITE_URL = `${SITE}/`;
    const t = { id: "11111111-2222-4333-8444-555555555555", number: 7, clientNumber: 3, subject: "Slow", company: "Acme", priority: "high" };
    expect(mailText.newTicket(t, "Jo", "hi").body).toContain(`${SITE}/?go=tickets&id=${t.id}`);
    expect(mailText.clientReply(t, "Jo", "hi").body).toContain(`${SITE}/?go=tickets&id=${t.id}`);
    expect(mailText.teamReply(t, "Sam", "hi").body).toContain(`${SITE}/?go=my-tickets&id=${t.id}`);
    expect(mailText.updatePublished({ id: "u1", weekStart: "2026-12-07", summary: null, by: "Mike" }).body).toContain(`${SITE}/?go=updates&id=u1`);
    expect(mailText.reminder({ company: "Acme", invoice: "INV-1", owed: "$1.00", dueOn: "2026-12-01", late: true, step: "" }).body).toContain(`${SITE}/?go=my-tickets`);
    // The whole email, footer included, carries the address once.
    const sent: string[] = [];
    await queueMail({ query: async (_sql: string, args: unknown[]) => { sent.push(String(args[5])); return { rows: [], rowCount: 1 }; } } as never, "org",
      [{ kind: "ticket_new", to: { email: "sam@taper.example" }, ...mailText.newTicket(t, "Jo", "hi"), refId: t.id }]);
    expect(sent[0]!.split(SITE).length - 1).toBe(1);
  });
});

describe.skipIf(!DATABASE_URL)("client tickets: allowance and who hears", () => {
  let db: ScratchDatabase;
  let org: Org;
  let tickets: DeskTickets;
  const clock = new Date("2026-12-09T15:00:00Z");
  let initech: string, acme: string;
  let sam: DeskUser, dan: DeskUser, jo: DeskUser, ann: DeskUser, ada: DeskUser;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    initech = randomUUID(); acme = randomUUID();
    let n = 0;
    for (const [pid, name] of [[initech, "Initech"], [acme, "Acme Corp"]] as const) {
      const r = await org.commands.execute({ key: `p-${n++}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: pid, name, roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    }
    const owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    dan = await auth.createUser({ email: "dan@initech.example", name: "Dan", role: "client_user", partyId: initech, password: PW }, owner);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    ada = await auth.createUser({ email: "ada@acme.example", name: "Ada", role: "client_admin", partyId: acme, password: PW }, owner);
    ann = await auth.createUser({ email: "ann@acme.example", name: "Ann", role: "client_user", partyId: acme, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  const open = (by: DeskUser, extra: Record<string, unknown> = {}) => tickets.create(by, { id: randomUUID(), subject: "qa_test_ ticket", body: "Please look", ...extra });
  const outbox = async (ref: string) => (await db.owner.query("select to_email, body from desk_outbox where ref_id = $1 and kind = 'ticket_reply' order by to_email", [ref])).rows;

  it("doesn't count tickets the team opened toward the client's hourly allowance", async () => {
    for (let i = 0; i < 10; i++) await open(sam, { partyId: initech });
    expect(await code(open(dan))).toBe("resolved");
  });

  it("holds a company to 10 tickets an hour, even sent all at once", async () => {
    const results = await Promise.all(Array.from({ length: 15 }, () => code(open(dan))));
    expect(results.filter((r) => r === "resolved")).toHaveLength(9); // with the one above, 10
    expect(results.filter((r) => r === "TOO_MANY")).toHaveLength(6);
  });

  it("tells the company's client admins when the team replies on a ticket the team opened", async () => {
    const t = await open(sam, { partyId: acme });
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "We moved your data." });
    const rows = await outbox(t.id);
    expect(rows.map((r) => r.to_email)).toEqual(["ada@acme.example", "jo@acme.example"]);
    expect(String(rows[0]!.body)).toMatch(/replied to Acme Corp's ticket/);
    // A ticket a client opened still goes to that client only.
    const mine = await open(ann);
    await tickets.addMessage(sam, mine.id, { id: randomUUID(), body: "On it." });
    expect((await outbox(mine.id)).map((r) => r.to_email)).toEqual(["ann@acme.example"]);
    void jo; void ada;
  });
});
