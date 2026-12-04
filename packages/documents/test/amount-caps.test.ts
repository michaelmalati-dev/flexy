// Draft amounts are capped like every amount the ledger stores (#28 M4;
// LED-9). A draft that could never be approved is refused when it is saved,
// the same way on every store: Postgres keeps a draft's subtotal in a bigint
// column, which a 10^17-dollar line used to overflow.

import { describe, expect, it } from "vitest";
import { AMOUNT_MAX } from "@flexy/ledger";
import type { DocumentResult, SaveDraftRequest } from "../src";
import { A, MICHAEL, US } from "../../ledger/test/fixtures";
import { world } from "./world";

/** Each refusal as code@line/field. */
function shape(r: DocumentResult): string[] | string {
  return r.status === "refused" ? r.errors.map((e) => `${e.code}@${e.line ?? ""}/${e.field ?? ""}`) : r.status;
}
const line = (quantity: string, unitPrice: string): SaveDraftRequest["lines"][number] =>
  ({ accountId: A.software, description: "Big", quantity, unitPrice });

describe("draft amounts are capped (LED-9)", () => {
  it("refuses a line above the cap either way, and saves and approves one at the cap", async () => {
    const { service, draft } = await world();
    // One cent over, either way; and 10^17 dollars, past what a bigint holds.
    for (const [quantity, unitPrice] of [["1", "10000000000000.01"], ["-1", "10000000000000.01"], ["1", "100000000000000000"]]) {
      expect(shape(await draft("invoice", "sales", { lines: [line(quantity!, unitPrice!)] }))).toEqual(["AMOUNT_TOO_LARGE@1/amount"]);
    }
    const at = await draft("invoice", "sales", { lines: [line("1", "10000000000000.00")] });
    if (at.status !== "saved") throw new Error(JSON.stringify(at));
    expect(at.current.subtotal).toBe(AMOUNT_MAX);
    expect((await service.approve(at.documentId, at.version, MICHAEL)).status).toBe("saved");
  });

  it("refuses lines that come to more than the cap together", async () => {
    const { draft } = await world();
    const half = line("1", "5000000000000.00");
    expect((await draft("invoice", "sales", { lines: [half, half] })).status).toBe("saved");
    expect(shape(await draft("invoice", "sales", { lines: [half, half, line("1", "0.01")] }))).toEqual(["AMOUNT_TOO_LARGE@/subtotal"]);
  });

  it("refuses a transfer whose amount leaving or arriving is above the cap", async () => {
    const { draft } = await world();
    const transfer = (amount: string, toAmount: string) => draft("transfer", "purchase", {
      header: { entityId: US, documentDate: "2026-12-03", bankAccountId: A.cash, toBankAccountId: A.eurBank, amount, toAmount }, lines: [],
    });
    expect(shape(await transfer("10000000000000.01", "9.40"))).toEqual(["AMOUNT_TOO_LARGE@/amount"]);
    expect(shape(await transfer("10.00", "10000000000000.01"))).toEqual(["AMOUNT_TOO_LARGE@/toAmount"]);
    expect((await transfer("10000000000000.00", "9.40")).status).toBe("saved");
  });
});
