// Email through the outbox (decision 35): which events queue which emails, to
// whom; that clients never read the outbox; that no email carries a password;
// and sending: once each, retried on failure, failed after MAX_ATTEMPTS.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appTransaction } from "@flexy/db";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { CLIENT_MESSAGES_PER_WINDOW, CLIENT_TICKETS_PER_HOUR, CLIENT_WINDOW_MS, DeskAuth, DeskAuthError, DeskOutbox, DeskTickets, MAX_ATTEMPTS, SendError, createApi, retryDelayMinutes, resendSender, type DeskUser, type Sender } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : String((e as Error).message ?? e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk email", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let tickets: DeskTickets;
  let clock = new Date("2026-12-09T15:00:00Z");
  let acme: string;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser, val: DeskUser, jo: DeskUser, ann: DeskUser;

  const mails = async (where = "true", params: unknown[] = []) =>
    (await db.owner.query(`select kind, to_email, subject, body, ref_id, status from desk_outbox where org_id = $1 and ${where} order by created_at, to_email`, [org.orgId, ...params])).rows;
  const clear = () => db.owner.query("delete from desk_outbox where org_id = $1", [org.orgId]);

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    acme = randomUUID();
    const r = await org.commands.execute({ key: "p-acme", principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    val = await auth.createUser({ email: "val@taper.example", name: "Val", role: "viewer", password: PW }, owner);
    const gone = await auth.createUser({ email: "gone@taper.example", name: "Gone", role: "member", password: PW }, owner);
    await auth.disableUser(gone.id, owner, owner.id);
    jo = await auth.createUser({ email: "jo@acme.example", name: "Jo", role: "client_admin", partyId: acme, password: PW }, owner);
    ann = await auth.createUser({ email: "ann@acme.example", name: "Ann", role: "client_user", partyId: acme, password: PW }, owner);
    await clear();
  });
  afterAll(async () => { await db.drop(); });

  it("emails a new login its address, never its password", async () => {
    await auth.createUser({ email: "lee@acme.example", name: "Lee", role: "client_user", partyId: acme, password: PW, notify: { byName: "Jo" } }, jo);
    const [m] = await mails();
    expect(m).toMatchObject({ kind: "new_login", to_email: "lee@acme.example", subject: "Your Taper Desk login" });
    expect(m!.body).toContain("Jo gave you a Taper Desk login for Acme Corp");
    expect(m!.body).not.toContain(PW);
    await clear();
  });

  it("tells the team about a client's new ticket: members and above, active only", async () => {
    const t = await tickets.create(jo, { id: randomUUID(), subject: "Export is broken", body: "The CSV export is empty.", priority: "high" });
    const m = await mails();
    expect(m.map((x) => x.to_email)).toEqual(["mike@taper.example", "priya@taper.example", "sam@taper.example"]);
    expect(m[0]).toMatchObject({ kind: "ticket_new", ref_id: t.id });
    expect(m[0]!.subject).toMatch(/^New ticket HELP-\d+ from Acme Corp: Export is broken$/);
    expect(m[0]!.body).toContain("> The CSV export is empty.");
    // A ticket the team opens for a client sends nothing.
    await clear();
    await tickets.create(sam, { id: randomUUID(), subject: "Logged by phone", body: "Called in.", partyId: acme });
    expect(await mails()).toEqual([]);
  });

  it("sends a team reply to the client who opened it; an internal note sends nothing", async () => {
    const t = await tickets.create(ann, { id: randomUUID(), subject: "Invoice question", body: "Why two lines?" });
    await clear();
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Checking with the team.", visibility: "internal" });
    expect(await mails()).toEqual([]);
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "One is the travel time.", visibility: "client" });
    const [m, ...rest] = await mails();
    expect(rest).toEqual([]);
    expect(m).toMatchObject({ kind: "ticket_reply", to_email: "ann@acme.example", ref_id: t.id });
    expect(m!.subject).toMatch(/^Re: \[Taper #\d+\] Invoice question$/);
    expect(m!.body).toContain("Sam from Taper replied");
    await clear();
  });

  it("sends a client's reply to whoever has the ticket, or the team when nobody does", async () => {
    const t = await tickets.create(jo, { id: randomUUID(), subject: "Slow page", body: "It's slow." });
    await clear();
    await tickets.addMessage(jo, t.id, { id: randomUUID(), body: "Still slow." });
    expect((await mails()).map((x) => x.to_email)).toEqual(["mike@taper.example", "priya@taper.example", "sam@taper.example"]);
    await clear();
    await tickets.update(owner, t.id, { assigneeId: sam.id });
    await tickets.addMessage(ann, t.id, { id: randomUUID(), body: "Any news?" });
    const m = await mails();
    expect(m.map((x) => [x.kind, x.to_email])).toEqual([["ticket_client_reply", "sam@taper.example"]]);
    expect(m[0]!.body).toContain("Ann at Acme Corp replied");
    // A retried reply (the same request id) emails once.
    await clear();
    const again = { id: randomUUID(), body: "Hello?" };
    await tickets.addMessage(ann, t.id, again);
    await tickets.addMessage(ann, t.id, again).catch(() => undefined);
    expect(await mails()).toHaveLength(1);
  });

  it("never lets a client read the outbox, in the code or in the database", async () => {
    const outbox = new DeskOutbox(db.pool, org.orgId);
    expect(await code(outbox.list(jo))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(outbox.list(sam))).toBe("ROLE_NOT_ALLOWED");
    expect(await code(outbox.list(val))).toBe("ROLE_NOT_ALLOWED");
    expect((await outbox.list(priya)).rows.length).toBeGreaterThan(0);
    const seen = await appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", [acme]);
      return (await c.query("select count(*)::int as n from desk_outbox")).rows[0]!.n as number;
    }, { readOnly: true });
    expect(seen).toBe(0);
    // Nor change what is queued: the address isn't writable at all, and the status only by the team.
    const write = (sql: string) => appTransaction(db.pool, org.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', $1, true)", [acme]);
      return (await c.query(sql)).rowCount;
    });
    expect(await code(write("update desk_outbox set to_email = 'x@evil.example'"))).toMatch(/permission denied/);
    expect(await write("update desk_outbox set status = 'sent'")).toBe(0);
  });

  it("sends each queued email once, tries a failure again, and gives up after the last try", async () => {
    await clear();
    // Without a sender nothing goes, and the emails wait.
    expect(await new DeskOutbox(db.pool, org.orgId).send()).toEqual({ sent: 0, failed: 0, retrying: 0, configured: false });
    const t = await tickets.create(jo, { id: randomUUID(), subject: "Two emails", body: "x" });
    expect(await mails("status = 'queued'")).toHaveLength(3);

    const sent: string[] = [];
    let down = false;
    const sender: Sender = async (m) => { if (down) throw new Error("Resend answered 500: down"); sent.push(m.to); return `re_${sent.length}`; };
    let now = clock;
    const outbox = new DeskOutbox(db.pool, org.orgId, { sender, from: "Taper Desk <desk@taper.example>" }, () => now);
    // Two senders at once still send each email once.
    const [a, b] = await Promise.all([outbox.send(), outbox.send()]);
    expect(a.sent + b.sent).toBe(3);
    expect(sent.sort()).toEqual(["mike@taper.example", "priya@taper.example", "sam@taper.example"]);
    expect(await mails("status = 'sent'")).toHaveLength(3);
    expect(await outbox.send()).toMatchObject({ sent: 0 });

    // A failure stays queued and is tried again once its wait is over (1, 2, 4 ... minutes); after MAX_ATTEMPTS it has failed.
    await tickets.addMessage(sam, t.id, { id: randomUUID(), body: "Reply", visibility: "client" });
    down = true;
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      expect(await outbox.send()).toMatchObject({ sent: 0, retrying: 1 });
      expect(await outbox.send()).toMatchObject({ sent: 0, retrying: 0 }); // not due yet: no retry before its wait is over
      now = new Date(now.getTime() + retryDelayMinutes(i) * 60_000);
    }
    expect(await outbox.send()).toMatchObject({ failed: 1 });
    const list = await outbox.list(owner, { status: "failed" });
    expect(list.rows).toHaveLength(1);
    expect(list).toMatchObject({ configured: true, failed: 1, queued: 0 });
    expect(list.rows[0]).toMatchObject({ toEmail: "jo@acme.example", attempts: MAX_ATTEMPTS, lastError: "Resend answered 500: down" });
    // A partner puts it back; it goes once Resend is back.
    expect(await code(outbox.retry(sam, list.rows[0]!.id))).toBe("ROLE_NOT_ALLOWED");
    await outbox.retry(priya, list.rows[0]!.id);
    down = false;
    expect(await outbox.sendNow(owner)).toMatchObject({ sent: 1 });
    expect(sent).toContain("jo@acme.example");
  });

  it("keeps sending the rest when one email fails (QA M2)", async () => {
    await clear();
    await tickets.create(jo, { id: randomUUID(), subject: "Three emails", body: "x" });
    const sent: string[] = [];
    const sender: Sender = async (m) => { if (m.to === "mike@taper.example") throw new Error("bounced"); sent.push(m.to); return `re_${sent.length}`; };
    const outbox = new DeskOutbox(db.pool, org.orgId, { sender, from: "Taper Desk <desk@taper.example>" }, () => clock);
    expect(await outbox.send()).toMatchObject({ sent: 2, retrying: 1 });
    expect(sent.sort()).toEqual(["priya@taper.example", "sam@taper.example"]);
  });

  it("caps how many tickets a client company opens, and how many messages a client login writes (QA M1)", async () => {
    await clear();
    // Earlier tests opened some of Acme's tickets in this same hour; the cap counts those too.
    let refused = 0;
    for (let i = 0; i <= CLIENT_TICKETS_PER_HOUR; i++) if (await code(tickets.create(jo, { id: randomUUID(), subject: `Flood ${i}`, body: "x" })) === "TOO_MANY") refused++;
    expect(refused).toBeGreaterThan(0);
    const byClients = Number((await db.owner.query(
      "select count(*) from desk_ticket t join desk_user u on u.id = t.created_by where t.party_id = $1 and u.kind = 'client' and t.created_at > $2",
      [jo.partyId, new Date(clock.getTime() - 3_600_000)])).rows[0]!.count);
    expect(byClients).toBe(CLIENT_TICKETS_PER_HOUR);
    // Sent all at once from a company with none yet, the cap still holds (QA retest: parallel requests slipped past it).
    const fresh = randomUUID();
    const made = await org.commands.execute({ key: `p-${fresh}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: fresh, name: "Burst Co", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (made.status !== "done") throw new Error(JSON.stringify(made));
    const burstUser = await auth.createUser({ email: "burst@burst.example", name: "Burst", role: "client_user", partyId: fresh, password: PW }, null);
    const burst = await Promise.all(Array.from({ length: 15 }, (_, i) => code(tickets.create(burstUser, { id: randomUUID(), subject: `Burst ${i}`, body: "x" }))));
    expect(burst.filter((r) => r === "TOO_MANY")).toHaveLength(15 - CLIENT_TICKETS_PER_HOUR);
    expect(Number((await db.owner.query("select count(*) from desk_ticket where party_id = $1", [fresh])).rows[0]!.count)).toBe(CLIENT_TICKETS_PER_HOUR);
    // The team isn't limited.
    expect((await tickets.create(sam, { id: randomUUID(), partyId: jo.partyId, subject: "From the team", body: "x" })).id).toBeTruthy();

    // Messages: one login writes at most CLIENT_MESSAGES_PER_WINDOW in any ten minutes, even all at once.
    // (Each ticket burstUser opened carried its first message, so its window is already part used.)
    const talker = await auth.createUser({ email: "talk@burst.example", name: "Talk", role: "client_user", partyId: fresh, password: PW }, null);
    const [first] = (await tickets.list(talker, { view: "all" }));
    const sent = await Promise.all(Array.from({ length: CLIENT_MESSAGES_PER_WINDOW + 5 }, () =>
      code(tickets.addMessage(talker, first!.id, { id: randomUUID(), body: "Any news?" }))));
    expect(sent.filter((r) => r === "resolved")).toHaveLength(CLIENT_MESSAGES_PER_WINDOW);
    expect(sent.filter((r) => r === "TOO_MANY")).toHaveLength(5);
    // The team still writes, and the login writes again once the window has passed.
    expect(await code(tickets.addMessage(sam, first!.id, { id: randomUUID(), body: "Looking now." }))).toBe("resolved");
    const was = clock;
    clock = new Date(clock.getTime() + CLIENT_WINDOW_MS + 1000);
    try {
      expect(await code(tickets.addMessage(talker, first!.id, { id: randomUUID(), body: "Thanks" }))).toBe("resolved");
    } finally {
      // Later tests open more of Acme's tickets: start them after this hour's allowance.
      clock = new Date(was.getTime() + 2 * 3_600_000);
    }
  });

  it("posts to Resend with the key and reads its answer", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const ok = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify({ id: "re_123" }), { status: 200 }); }) as unknown as typeof fetch;
    const id = await resendSender("re_key", ok)({ from: "Taper <desk@taper.example>", to: "jo@acme.example", subject: "Hi", text: "Body" });
    expect(id).toBe("re_123");
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer re_key");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ from: "Taper <desk@taper.example>", to: ["jo@acme.example"], subject: "Hi", text: "Body" });
    const bad = (async () => new Response(JSON.stringify({ name: "validation_error", message: "Invalid from" }), { status: 422 })) as unknown as typeof fetch;
    await expect(resendSender("re_key", bad)({ from: "x", to: "y@z.co", subject: "s", text: "t" })).rejects.toThrow("Resend answered 422: Invalid from");
  });

  it("serves the outbox to partners and owners over the API, and emails logins added there", async () => {
    const api = createApi(auth, { secureCookies: false }, { outbox: new DeskOutbox(db.pool, org.orgId) });
    const h = { host: "x", "content-type": "application/json" };
    const as = async (email: string) => ({ ...h, cookie: String((await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email, password: PW } })).headers["set-cookie"]).split(";")[0]! });
    const mike = await as("mike@taper.example"), sam_ = await as("sam@taper.example");
    expect((await api({ method: "GET", path: "/api/outbox", headers: sam_, body: undefined })).status).toBe(403);
    const r = await api({ method: "GET", path: "/api/outbox", headers: mike, body: undefined, query: { status: "sent" } });
    expect(r.status).toBe(200);
    expect((r.body as { rows: { status: string }[] }).rows.every((x) => x.status === "sent")).toBe(true);
    expect((await api({ method: "POST", path: "/api/outbox/send", headers: mike, body: {} })).body).toMatchObject({ configured: false });
    await clear();
    const u = await api({ method: "POST", path: "/api/access/users", headers: mike, body: { email: "new@taper.example", name: "Nia", role: "member", password: "a-long-password-1" } });
    expect(u.status).toBe(200);
    expect((await mails()).map((m) => [m.kind, m.to_email])).toEqual([["new_login", "new@taper.example"]]);
    expect((await mails())[0]!.body).not.toContain("a-long-password-1");
  });

  // QA round 2, Medium: 50 or more failing emails at the front of the queue
  // held up newer email for about 25 minutes, and retries had no backoff.
  it("never lets failing email hold up fresh email, and backs off between tries", async () => {
    await clear();
    const dead = "dead@acme.example";
    const queue = (n: number, to: string) => db.owner.query(
      `insert into desk_outbox (org_id, kind, to_email, subject, body) select $1, 'ticket_reply', $2, 'qa_test_ subject', 'body' from generate_series(1, $3)`, [org.orgId, to, n]);
    await queue(89, dead);
    const sent: string[] = [];
    const sender: Sender = async (m) => { if (m.to === dead) throw new SendError("Resend answered 503: busy", true); sent.push(m.to); return "re_ok"; };
    let now = new Date("2026-12-10T16:00:00Z");
    const outbox = new DeskOutbox(db.pool, org.orgId, { sender, from: "Taper Desk <desk@taper.example>" }, () => now);
    // The first round tries the dead address once and leaves its other emails for later (QA round 3, L-5);
    // a failed one waits a minute, then 2, 4 ...
    expect(await outbox.send(50)).toMatchObject({ sent: 0, retrying: 1 });
    await queue(1, "good@acme.example");
    // Five minutes later (the next scheduled round): fresh email goes before retries, so the good one is sent now.
    now = new Date(now.getTime() + 5 * 60_000);
    const second = await outbox.send(50);
    expect(sent).toEqual(["good@acme.example"]);
    expect(second.sent).toBe(1);
    // No retry comes before its wait: the next try of each is 1 minute after its last, then 2, then 4.
    const waits = (await db.owner.query(
      "select attempts, round(extract(epoch from next_attempt_at - $2::timestamptz) / 60) as mins from desk_outbox where org_id = $1 and to_email = $3 and status = 'queued' and attempts > 0 group by 1, 2 order by 1",
      [org.orgId, now, dead])).rows.map((r) => [Number(r.attempts), Number(r.mins)]);
    expect(waits.every(([a, m]) => m! <= retryDelayMinutes(a!))).toBe(true);
    expect(retryDelayMinutes(1)).toBe(1);
    expect(retryDelayMinutes(3)).toBe(4);
    expect(retryDelayMinutes(12)).toBe(60);
  });

  it("fails at once on a refusal trying again won't fix, and retries one that may pass", async () => {
    await clear();
    await db.owner.query(`insert into desk_outbox (org_id, kind, to_email, subject, body) values ($1, 'ticket_reply', 'bad@acme.example', 's', 'b'), ($1, 'ticket_reply', 'busy@acme.example', 's', 'b')`, [org.orgId]);
    const reply = (status: number) => (async () => new Response(JSON.stringify({ message: `status ${status}` }), { status })) as unknown as typeof fetch;
    const answers: Record<string, number> = { "bad@acme.example": 422, "busy@acme.example": 429 };
    const sender: Sender = (m) => resendSender("re_key", reply(answers[m.to]!))(m);
    const r = await new DeskOutbox(db.pool, org.orgId, { sender, from: "Taper <desk@taper.example>" }, () => new Date("2026-12-10T16:00:00Z")).send();
    expect(r).toMatchObject({ failed: 1, retrying: 1 });
    expect((await mails("status = 'failed'")).map((m) => m.to_email)).toEqual(["bad@acme.example"]);
    const down = (async () => { throw new Error("connect ETIMEDOUT"); }) as unknown as typeof fetch;
    await expect(resendSender("re_key", down)({ from: "x", to: "y@z.co", subject: "s", text: "t" })).rejects.toMatchObject({ retryable: true });
  });

  // QA round 2, Medium: a viewer could be assigned a ticket and then got the
  // client's replies while the rest of the team got nothing.
  it("never assigns a ticket to a viewer, or sends a viewer a client's reply", async () => {
    const t = await tickets.create(jo, { id: randomUUID(), subject: "Viewer routing", body: "x" });
    expect(await code(tickets.update(owner, t.id, { assigneeId: val.id }))).toBe("BAD_INPUT");
    const detail = await tickets.get(t.id, owner);
    expect(detail.kind === "staff" && detail.team.map((m) => m.id)).not.toContain(val.id);
    // A ticket assigned to a viewer before this fix: the client's reply goes to the team, not the viewer.
    await db.owner.query("update desk_ticket set assignee_id = $2 where id = $1", [t.id, val.id]);
    await clear();
    await tickets.addMessage(ann, t.id, { id: randomUUID(), body: "Any news?" });
    const to = (await mails()).map((m) => m.to_email);
    expect(to).not.toContain("val@taper.example");
    expect(to).toEqual(expect.arrayContaining(["mike@taper.example", "priya@taper.example", "sam@taper.example"]));
  });
});
