// Lock holders on Postgres (CLS-2, #24 and #55): a non-holder can't take over
// a closed period by re-closing it, and a reopen request goes stale when the
// lock changes hands. Tax-code rates read back as they were stored (#55).

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { CommandResult, SetupCommand } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

function codes(r: CommandResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

async function withClosers(o: Org) {
  const clerk = randomUUID();
  let n = 0;
  const as = (principalId: string, command: SetupCommand) => o.commands.execute({ key: `lock-${n++}`, principalId, command });
  expect((await as(o.ids.michael!, { type: "principal.setRoles", principalId: o.ids.controller!, roles: ["close_periods"] })).status).toBe("done");
  expect((await as(o.ids.michael!, { type: "principal.create", principal: { id: clerk, kind: "person", name: "Clerk", roles: ["close_periods"] } })).status).toBe("done");
  const target = { entityId: o.ids.us!, periodId: o.ids.dec!, module: "gl" };
  const close = (lockHolderId?: string): SetupCommand => ({ type: "period.setStatus", ...target, status: "closed", lockHolderId });
  const reopen: SetupCommand = { type: "period.setStatus", ...target, status: "open" };
  const holder = async () => (await o.store.setup()).periodLockHolder(o.ids.us!, o.ids.dec!, "gl", (await o.store.setup()).baseLayerId());
  return { clerk, as, close, reopen, holder, target };
}

if (!DATABASE_URL) {
  describe("Postgres lock holders", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres lock holders (CLS-2)", () => {
    it("refuses a re-close by a non-holder, so the lock can't be taken over (#24)", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      expect(codes(await w.as(w.clerk, w.close()))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
      expect(codes(await w.as(w.clerk, w.close(w.clerk)))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
      expect(codes(await w.as(w.clerk, w.reopen))).toEqual(["LOCK_HOLDER_APPROVAL_REQUIRED"]);
      expect(await w.holder()).toBe(o.ids.controller);
    });

    it("refuses a reopen request after the lock changed hands (#55)", async () => {
      const o = await newOrg(db.pool);
      const w = await withClosers(o);
      expect((await w.as(o.ids.controller!, w.close())).status).toBe("done");
      const requestId = randomUUID();
      expect((await w.as(w.clerk, { type: "period.requestReopen", requestId, ...w.target, status: "open", reason: "Late bill" })).status).toBe("done");
      expect((await w.as(o.ids.controller!, w.close(o.ids.michael!))).status).toBe("done");
      expect(codes(await w.as(o.ids.controller!, { type: "period.decideReopen", requestId, decision: "approve" }))).toEqual(["REOPEN_REQUEST_STALE"]);
      expect(codes(await w.as(o.ids.michael!, { type: "period.decideReopen", requestId, decision: "approve" }))).toEqual(["REOPEN_REQUEST_STALE"]);
      expect((await o.store.setup()).periodStatus(o.ids.us!, o.ids.dec!, "gl", (await o.store.setup()).baseLayerId())).toBe("closed");
    });
  });

  describe("Postgres tax-code rates (#55)", () => {
    it("refuses 13 decimals and reads back a stored rate exactly as the memory store holds it", async () => {
      const o = await newOrg(db.pool);
      const run = (key: string, command: SetupCommand) => o.commands.execute({ key, principalId: o.ids.michael!, command });
      const create = (code: string, rate: string): SetupCommand => ({ type: "taxCode.create", code, name: code, kind: "taxable", components: [{ id: "c", name: "C", authority: "State", accountId: o.ids.software!, rates: [{ from: "2026-01-01", rate }] }] });
      expect(codes(await run("t1", create("T13", "0.0625000000001")))).toEqual(["TAX_CODE_INVALID"]);
      expect((await run("t2", create("T5", "0.06250"))).status).toBe("done");
      expect((await o.store.setup()).taxCode("T5")!.components[0]!.rates[0]!.rate).toBe("0.0625");
    });
  });
}
