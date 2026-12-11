// B4 slice 7: the words Invoices and Suppliers show, worked out in the page.
import { describe, expect, it } from "vitest";
import type { InvoiceList } from "../src/api";
import { expectsPayment } from "../src/InvoicesScreen";
import { supplierStatus } from "../src/SuppliersScreen";

type Row = InvoiceList["invoices"][number];
const row = (o: Partial<Row>): Row => ({
  id: "i", number: "INV-000001", customerId: "c", customerName: "Acme", issuedOn: "2026-11-26", dueOn: "2026-12-10", totalCents: 100000, openCents: 100000,
  status: "owed", daysLate: null, paidOn: null, version: 1, createdBy: "u", createdByName: "Sam", ...o,
} as Row);
const TODAY = "2026-12-11";

describe("Taper expects payment", () => {
  it("is the due date for a customer with no history, and not known once it's late", () => {
    expect(expectsPayment(row({ dueOn: "2026-12-20" }), TODAY, null)).toEqual({ text: "Dec 20", tone: "green" });
    expect(expectsPayment(row({ status: "late", dueOn: "2026-11-24", daysLate: 17 }), TODAY, null)).toEqual({ text: "Not known yet", tone: null });
  });
  it("moves the due date by how late they usually pay, never before today", () => {
    expect(expectsPayment(row({ dueOn: "2026-12-20" }), TODAY, 19)).toEqual({ text: "Jan 8, 19 days late", tone: "amber" });
    expect(expectsPayment(row({ dueOn: "2026-12-20" }), TODAY, 0)).toEqual({ text: "Dec 20", tone: "green" });
    // 12 days late now, usually 19: a week from today.
    expect(expectsPayment(row({ status: "late", dueOn: "2026-11-29", daysLate: 12 }), TODAY, 19)).toEqual({ text: "Dec 18, 19 days late", tone: "amber" });
    // Later than they usually are: today at the earliest.
    expect(expectsPayment(row({ status: "late", dueOn: "2026-11-01", daysLate: 40 }), TODAY, 19)).toEqual({ text: "Today, 40 days late", tone: "amber" });
  });
  it("says what happened to drafts, paid and voided invoices", () => {
    expect(expectsPayment(row({ status: "draft" }), TODAY, 19).text).toBe("After you send it");
    expect(expectsPayment(row({ status: "paid", dueOn: "2026-11-15", paidOn: "2026-11-28" }), TODAY, 19).text).toBe("Paid 13 days late");
    expect(expectsPayment(row({ status: "paid", dueOn: "2026-11-15", paidOn: "2026-11-15" }), TODAY, 19).text).toBe("Paid on time");
    expect(expectsPayment(row({ status: "paid", dueOn: "2026-11-15", paidOn: "2026-11-16" }), TODAY, 19).text).toBe("Paid 1 day late");
    expect(expectsPayment(row({ status: "voided" }), TODAY, 19).text).toBe("–");
  });
});

describe("a supplier's status", () => {
  it("is Owed, a bill waiting, Active when paid this year, else Can be archived", () => {
    expect(supplierStatus({ owedCents: 480000, openBills: 1, paidThisYearCents: 0 })).toEqual({ label: "Owed", tone: "amber" });
    expect(supplierStatus({ owedCents: 0, openBills: 1, paidThisYearCents: 64000 })).toEqual({ label: "Bill waiting", tone: "indigo" });
    expect(supplierStatus({ owedCents: 0, openBills: 0, paidThisYearCents: 64000 })).toEqual({ label: "Active", tone: "green" });
    expect(supplierStatus({ owedCents: 0, openBills: 0, paidThisYearCents: 0 })).toEqual({ label: "Can be archived", tone: "gray" });
  });
});
