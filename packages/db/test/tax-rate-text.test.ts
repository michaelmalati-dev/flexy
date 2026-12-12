// Tax-code rate text stored before the commands normalized it (#55, LED-9):
// loading setup normalizes it, so Postgres and the memory store hand the
// engine the same strings.

import { afterAll, describe, expect, it } from "vitest";
import type { SetupCommand } from "@flexy/ledger";
import { DATABASE_URL, newOrg, scratchDatabase, taxSetup } from "./support";

if (!DATABASE_URL) {
  describe("Postgres tax-code rate text", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Postgres tax-code rate text (#55)", () => {
    it("normalizes rates and recoverable shares stored in an older form when setup is loaded", async () => {
      const o = await newOrg(db.pool);
      await taxSetup(o);
      const create: SetupCommand = { type: "taxCode.create", code: "OLD", name: "Old", kind: "taxable", components: [
        { id: "c", name: "C", authority: "State", accountId: o.ids.software!, recoverable: "0.5", rates: [{ from: "2026-01-01", rate: "0.0625" }, { from: "2027-01-01", rate: "0.07" }] }] };
      expect((await o.commands.execute({ key: "t", principalId: o.ids.michael!, command: create })).status).toBe("done");
      // A row as an earlier version wrote it: trailing zeros, and a whole-number share with a point.
      const { rowCount } = await db.owner.query(
        `update tax_code set components = replace(replace(replace(components::text, '"0.0625"', '"0.06250"'), '"0.07"', '"0.070000000000"'), '"0.5"', '"0.50"')::jsonb
          where org_id = $1 and code = 'OLD'`, [o.orgId]);
      expect(rowCount).toBe(1);
      const { rows } = await db.owner.query("select components::text as c from tax_code where org_id = $1 and code = 'OLD'", [o.orgId]);
      expect(String(rows[0]!.c)).toContain("0.06250");
      const c = (await o.store.setup()).taxCode("OLD")!.components[0]!;
      expect(c.rates.map((r) => r.rate)).toEqual(["0.0625", "0.07"]);
      expect(c.recoverable).toBe("0.5");
    });
  });
}
