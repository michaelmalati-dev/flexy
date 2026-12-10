// QA round 2, Medium: there was no period lock, so any 2026 month could change
// today, and a void reversed on the original date, rewriting a month's reported
// profit. Decision 38: Settings closes the books through a month's end, in the
// ledger itself, and nothing dated in a closed month posts.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkInvariants, verifyChains } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskBooks, DeskSettings, createApi, ensureBooks, ensureDeskApp, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? `${e.code}: ${e.message}` : String((e as Error).message ?? e); }
}

describe.skipIf(!DATABASE_URL)("Taper Desk: closing months", () => {
  let db: ScratchDatabase;
  let org: Org;
  let auth: DeskAuth;
  let books: DeskBooks;
  let settings: DeskSettings;
  let owner: DeskUser, priya: DeskUser, sam: DeskUser;
  let acme: string;
  let revenue: Record<string, string>;
  const clock = new Date("2026-12-09T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });
  const invoice = async (issuedOn: string, dollars: string) => {
    const d = await books.createDraft(sam, { id: randomUUID(), customerId: acme, issuedOn, dueOn: "2026-12-31",
      lines: [{ accountId: revenue.Subscriptions, description: "qa_test_ subscription", quantity: "1", unitPrice: dollars }] });
    return books.create(priya, d.id, { expectedVersion: d.version });
  };
  /** Every journal dated in November, with its amount: what November's reported figures come from. */
  const november = async () => (await db.owner.query(
    `select j.id, sum(l.functional_amount)::text as net, count(*) as lines from journal j join journal_line l on l.org_id = j.org_id and l.journal_id = j.id
      where j.org_id = $1 and j.effective_date between '2026-11-01' and '2026-11-30' group by j.id order by j.id`, [org.orgId])).rows;

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    auth = new DeskAuth(db.pool, org.orgId);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-09");
    books = new DeskBooks(db.pool, org.orgId, link(), () => clock);
    settings = new DeskSettings(db.pool, org.orgId, () => clock, link());
    acme = randomUUID();
    const r = await org.commands.execute({ key: `p-${acme}`, principalId: org.ids.michael!, command: { type: "party.create", party: {
      id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    priya = await auth.createUser({ email: "priya@taper.example", name: "Priya", role: "partner", password: PW }, owner);
    sam = await auth.createUser({ email: "sam@taper.example", name: "Sam", role: "member", password: PW }, owner);
    revenue = Object.fromEntries((await books.accounts(sam)).revenue.map((a) => [a.name, a.id]));
  });
  afterAll(async () => { await db.drop(); });

  it("closes the books through November, and nothing dated in it posts, voids or undoes after that", async () => {
    const nov = await invoice("2026-11-05", "800.00");
    expect((await settings.get(sam)).closedThrough).toBeNull();
    expect(await code(settings.closeBooks(sam, { through: "2026-11-30" }))).toMatch(/^ROLE_NOT_ALLOWED/);
    expect(await code(settings.closeBooks(priya, { through: "2026-11-29" }))).toMatch(/^BAD_INPUT/);
    expect(await code(settings.closeBooks(priya, { through: "2026-12-31" }))).toMatch(/^BAD_INPUT: A month can be closed only once it has ended/);

    const reported = await november();
    const s = await settings.closeBooks(priya, { through: "2026-11-30" });
    expect(s.closedThrough).toBe("2026-11-30");
    expect((await settings.closeBooks(priya, { through: "2026-11-30" })).closedThrough).toBe("2026-11-30"); // again: nothing changes

    // The QA steps: void a November invoice, add one in November, add one in January.
    expect(await code(books.void(priya, nov.id, { expectedVersion: nov.version }))).toMatch(/^DOCUMENT_STATE: That date falls in a month whose books are closed/);
    expect(await code(invoice("2026-11-20", "1.00"))).toMatch(/^DOCUMENT_STATE: That date falls in a month whose books are closed/);
    expect(await code(invoice("2026-01-15", "1.00"))).toMatch(/^DOCUMENT_STATE/);
    expect(await code(books.receivePayment(priya, nov.id, { id: randomUUID(), date: "2026-11-25", amountCents: 10000 }))).toMatch(/^DOCUMENT_STATE/);
    expect(await november()).toEqual(reported);

    // December is open: paying the November invoice today works.
    await invoice("2026-12-02", "5.00");
    await books.receivePayment(priya, nov.id, { id: randomUUID(), date: "2026-12-09", amountCents: 10000 });
    expect(await november()).toEqual(reported);

    const reader = await org.store.reader();
    const setup = await org.store.setup();
    expect(checkInvariants(Object.assign(reader, { account: (id: string) => setup.account(id) }))).toEqual([]);
    expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
  });

  it("reopens from the latest month back, only by whoever closed it", async () => {
    expect(await code(settings.reopenBooks(owner, { through: "2026-10-31" }))).toMatch(/^ROLE_NOT_ALLOWED: Only Priya/);
    expect((await settings.reopenBooks(priya, { through: "2026-10-31" })).closedThrough).toBe("2026-10-31");
    const d = await invoice("2026-11-20", "2.00");
    expect(d.number).toBeTruthy();
    expect((await settings.reopenBooks(priya, { through: null })).closedThrough).toBeNull();
  });

  it("serves closing and reopening over the API", async () => {
    const api = createApi(auth, { secureCookies: false }, { settings });
    const h = { host: "x", "content-type": "application/json" };
    const si = await api({ method: "POST", path: "/api/sign-in", headers: h, body: { email: "mike@taper.example", password: PW } });
    const hc = { ...h, cookie: String(si.headers["set-cookie"]).split(";")[0]! };
    const r = await api({ method: "POST", path: "/api/settings/close", headers: hc, body: { through: "2026-09-30" } });
    expect(r.status).toBe(200);
    expect((r.body as { closedThrough: string; monthEnds: string[] }).closedThrough).toBe("2026-09-30");
    expect((r.body as { monthEnds: string[] }).monthEnds.at(-1)).toBe("2026-11-30");
    expect((await api({ method: "POST", path: "/api/settings/reopen", headers: hc, body: { through: null } })).status).toBe(200);
  });
});
