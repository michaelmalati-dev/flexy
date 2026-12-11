// QA round 4, M-3: saving the same client rate many times at once (the same
// request id, as a double-tapped Save or a retrying network sends) must land
// one rate and answer every request, never hang the pool or return a 500.
// Before the fix the settings save read the ledger's setup on a second
// connection while its transaction held the new row's key, and the other
// saves waiting on that key took every connection; when it didn't hang, the
// look-up-then-insert collided on the key.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, newOrg, scratchDatabase, type Org, type ScratchDatabase } from "../../db/test/support";
import { DeskAuth, DeskAuthError, DeskCustomers, DeskSettings, ensureBooks, ensureDeskApp, type DeskUser } from "../src";

const PW = "correct horse battery";
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof DeskAuthError ? e.code : `OTHER: ${String((e as Error).message ?? e)}`; }
}
/** Fails instead of hanging the test run. */
const within = <T>(ms: number, p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error(`still waiting after ${ms} ms`)), ms))]);

describe.skipIf(!DATABASE_URL)("Taper Desk: concurrent identical rate saves (QA round 4, M-3)", () => {
  let db: ScratchDatabase;
  let org: Org;
  let settings: DeskSettings, customers: DeskCustomers;
  let owner: DeskUser;
  let acme: string;
  const clock = new Date("2026-12-10T15:00:00Z");
  const link = () => ({ store: org.store, commands: org.commands });
  const rows = async (id: string) => Number((await db.owner.query("select count(*) from desk_client_rate where id = $1", [id])).rows[0]!.count);

  beforeAll(async () => {
    db = await scratchDatabase();
    org = await newOrg(db.pool);
    const auth = new DeskAuth(db.pool, org.orgId, () => clock);
    await ensureDeskApp(link());
    await ensureBooks(link(), db.pool, org.orgId, "2026-12-01");
    settings = new DeskSettings(db.pool, org.orgId, () => clock, link());
    customers = new DeskCustomers(db.pool, org.orgId, link(), () => clock);
    owner = await auth.createUser({ email: "mike@taper.example", name: "Mike", role: "owner", password: PW }, null);
    acme = randomUUID();
    const r = await org.commands.execute({ key: `p-${acme}`, principalId: org.ids.michael!, command: { type: "party.create", party: { id: acme, name: "Acme", roles: [{ role: "customer", controlAccountId: org.ids.receivables!, termsDays: 30 }] } } });
    if (r.status !== "done") throw new Error(JSON.stringify(r));
  });
  afterAll(async () => { await db.drop(); });

  it("answers 30 identical default-rate saves at once with one rate, and the pool still works", { timeout: 60_000 }, async () => {
    const requestId = randomUUID();
    const results = await within(20_000, Promise.all(Array.from({ length: 30 }, () => code(settings.setDefaultClientRate(owner, { cents: 12000, requestId })))));
    expect(results.filter((r) => r !== "resolved")).toEqual([]);
    expect(await rows(requestId)).toBe(1);
    // Nothing is left holding a connection: a plain read still answers.
    expect((await within(5_000, settings.get(owner))).defaultClientRate.cents).toBe(12000);
  });

  it("answers 30 identical customer-rate saves at once with one rate", { timeout: 60_000 }, async () => {
    const requestId = randomUUID();
    const results = await within(20_000, Promise.all(Array.from({ length: 30 }, () => code(customers.setRate(owner, acme, { cents: 14000, requestId })))));
    expect(results.filter((r) => r !== "resolved")).toEqual([]);
    expect(await rows(requestId)).toBe(1);
  });

  it("refuses the same request id for different rates at once as taken (409), never a 500", { timeout: 60_000 }, async () => {
    const requestId = randomUUID();
    const results = await within(20_000, Promise.all(Array.from({ length: 12 }, (_, i) => code(settings.setDefaultClientRate(owner, { cents: 12000 + i, requestId })))));
    expect(results.filter((r) => r === "resolved")).toHaveLength(1);
    expect(new Set(results.filter((r) => r !== "resolved"))).toEqual(new Set(["ID_TAKEN"]));
    expect(await rows(requestId)).toBe(1);
  });
});
