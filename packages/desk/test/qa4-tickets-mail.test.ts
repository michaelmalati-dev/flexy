// QA round 4:
//   M-9   a client at its message limit can't open new tickets either (each
//         one's first message is a client message, and each emails the team);
//   M-10  a sending setup the provider refuses (a wrong or revoked key) stops
//         the run and keeps every email queued with its tries unspent; a
//         refused address isn't tried again in the same run.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { CLIENT_MESSAGES_PER_WINDOW, CLIENT_WINDOW_MS, DeskAuth, DeskAuthError, DeskOutbox, DeskTickets, queueMail, resendSender, type DeskUser } from "../src";

const PW = "correct horse battery";
async function attempt(p: Promise<unknown>): Promise<{ code: string; retryAfter?: number | undefined }> {
  try { await p; return { code: "resolved" }; } catch (e) {
    return e instanceof DeskAuthError ? { code: e.code, retryAfter: (e as DeskAuthError & { retryAfterSeconds?: number }).retryAfterSeconds } : { code: `OTHER: ${String(e)}` };
  }
}
const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

describe.skipIf(!DATABASE_URL)("Taper Desk: ticket limit and email setup (QA round 4, M-9, M-10)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let tickets: DeskTickets;
  let dan: DeskUser;
  let clock = new Date("2026-12-10T15:00:00Z");
  const rows = async () => (await db.owner.query("select to_email, status, attempts, last_error from desk_outbox where org_id = $1 order by created_at, to_email", [org.orgId])).rows;
  const clear = () => db.owner.query("delete from desk_outbox where org_id = $1", [org.orgId]);

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId);
    tickets = new DeskTickets(db.pool, org.orgId, () => clock);
    const initech = randomUUID();
    const r = await org.commands.execute({ key: "p-initech", principalId: org.ids.michael!, command: { type: "party.create", party: { id: initech, name: "Initech", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    const owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    dan = await auth.createUser({ email: "dan@initech.example", name: "Dan", role: "client_admin", partyId: initech, password: PW }, owner);
  });
  afterAll(async () => { await db.drop(); });

  it("M-9: refuses a new ticket from a client at its message limit, with Retry-After, and emails nobody", async () => {
    const t = await tickets.create(dan, { id: randomUUID(), subject: "qa_test_ first", body: "hello" });
    for (let i = 1; i < CLIENT_MESSAGES_PER_WINDOW; i++) await tickets.addMessage(dan, t.id, { id: randomUUID(), body: `qa_test_ ${i}` });
    expect((await attempt(tickets.addMessage(dan, t.id, { id: randomUUID(), body: "one more" }))).code).toBe("TOO_MANY");
    await clear();
    const r = await attempt(tickets.create(dan, { id: randomUUID(), subject: "qa_test_after_limit", priority: "low", body: "x".repeat(7600) }));
    expect(r.code).toBe("TOO_MANY");
    expect(r.retryAfter).toBeGreaterThan(0);
    expect(await rows()).toEqual([]);
    // Once the window has passed, a new ticket opens again.
    clock = new Date(clock.getTime() + CLIENT_WINDOW_MS + 1000);
    expect((await attempt(tickets.create(dan, { id: randomUUID(), subject: "qa_test_ later", body: "ok" }))).code).toBe("resolved");
    await clear();
  });

  it("M-10: a revoked key stops the run and leaves all 20 emails queued, their tries unspent", async () => {
    await clear();
    await db.owner.query("begin");
    const c = { query: (sql: string, p?: unknown[]) => db.owner.query(sql, p) };
    await queueMail(c as never, org.orgId, Array.from({ length: 20 }, (_, i) => ({ kind: "ticket_new" as const, to: { email: `qa_test_${i}@example.com` }, subject: "Hi", body: "Body" })));
    await db.owner.query("commit");
    let calls = 0;
    const revoked = (async (...a: Parameters<typeof fetch>) => { calls++; return answer(401, { name: "validation_error", message: "API key is invalid" })(...a); }) as typeof fetch;
    const outbox = new DeskOutbox(db.pool, org.orgId, { sender: resendSender("re_revoked", revoked), from: "Taper <desk@taper.example>" }, () => clock);
    const result = await outbox.send();
    expect(result).toMatchObject({ sent: 0, failed: 0, retrying: 0, configured: true });
    expect(result.stopped).toMatch(/API key is invalid/);
    expect(calls).toBe(1);
    const after = await rows();
    expect(after).toHaveLength(20);
    expect(after.every((r) => r.status === "queued" && Number(r.attempts) === 0)).toBe(true);
    // Fixed: the next run sends them all.
    const good = new DeskOutbox(db.pool, org.orgId, { sender: resendSender("re_good", answer(200, { id: "msg_1" })), from: "Taper <desk@taper.example>" }, () => clock);
    expect(await good.send()).toMatchObject({ sent: 20, failed: 0 });
    await clear();
  });

  it("M-10: an address the provider refuses is tried once a run, not once per email", async () => {
    await db.owner.query("begin");
    const c = { query: (sql: string, p?: unknown[]) => db.owner.query(sql, p) };
    await queueMail(c as never, org.orgId, Array.from({ length: 5 }, (_, i) => ({ kind: "ticket_new" as const, to: { email: "qa_test_bad@example.com" }, subject: `Hi ${i}`, body: "Body", refId: randomUUID() })));
    await db.owner.query("commit");
    let calls = 0;
    const refuses = (async (...a: Parameters<typeof fetch>) => { calls++; return answer(422, { name: "validation_error", message: "Invalid to" })(...a); }) as typeof fetch;
    const outbox = new DeskOutbox(db.pool, org.orgId, { sender: resendSender("re_key", refuses), from: "Taper <desk@taper.example>" }, () => clock);
    expect(await outbox.send()).toMatchObject({ failed: 1 });
    expect(calls).toBe(1);
    await clear();
  });
});
